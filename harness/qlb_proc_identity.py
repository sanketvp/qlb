"""Linux process identity from /proc, by the rules of QLB's src/process-sighting.ts.

A record is `proc:<boot_id>:<pid ns inode>:<time ns inode>:<starttime ticks>`. The verdict for a recorded pid is
`alive`, `dead` or `unknown`, as `decideProcLiveness` gives it; unknown is never dead. The wall clock is never read.
test/harness-proc-identity.test.ts replays the model fixture that `decideProcLiveness` replays through this module.
Only the harness's Linux paths load it.
"""
from __future__ import annotations

import os
import re
from typing import NamedTuple, Optional, Tuple

PROC_ROOT = "/proc"
PREFIX = "proc:"
UNVERIFIABLE = PREFIX + "unverifiable"

_BOOT_ID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
_RECORD = re.compile(r"proc:(%s):([0-9]+):([0-9]+):([0-9]+)" % _BOOT_ID)
# JavaScript's String.prototype.trim and \s, so text reads as the TS reader reads it.
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff" + "".join(map(chr, range(0x2000, 0x200B)))
_JS_SPACES = re.compile("[%s]+" % re.escape(_JS_SPACE))
_JS_LINE_BREAK = re.compile("[\n\r\u2028\u2029]")
_GONE = re.compile("[ZXx]")
_RUNNING = re.compile("[RSDTtWKPI]")
_STAT_STATE = 3
_STAT_STARTTIME = 22


class Scope(NamedTuple):
    boot_id: str
    pid_ns: str
    time_ns: str


class Stat(NamedTuple):
    state: str
    ticks: int


class Facts(NamedTuple):
    scope: Optional[Scope]
    procfs_proven: bool
    signal: str
    stat: Optional[Stat]


def _read(path: str) -> Optional[str]:
    try:
        with open(path, "r", encoding="utf8", errors="replace") as fh:
            return fh.read()
    except (OSError, ValueError):
        return None


def _namespace(root: str, kind: str) -> Optional[str]:
    try:
        link = os.readlink(os.path.join(root, "self", "ns", kind))
    except (OSError, ValueError):
        return None
    match = re.fullmatch(r"%s:\[([0-9]+)\]" % kind, link)
    return match.group(1) if match else None


def read_scope(root: str) -> Optional[Scope]:
    raw = _read(os.path.join(root, "sys", "kernel", "random", "boot_id"))
    boot_id = None if raw is None else raw.strip(_JS_SPACE)
    pid_ns = _namespace(root, "pid")
    time_ns = _namespace(root, "time")
    if boot_id is None or not re.fullmatch(_BOOT_ID, boot_id) or pid_ns is None or time_ns is None:
        return None
    return Scope(boot_id, pid_ns, time_ns)


def procfs_proven(root: str, own_pid: int) -> bool:
    """`root`'s `self/status` NSpid is one field equal to own_pid, so `root/<pid>` numbers pids as signal 0 does."""
    status = _read(os.path.join(root, "self", "status"))
    if status is None:
        return False
    for line in _JS_LINE_BREAK.split(status):
        match = re.match(r"NSpid:[ \t]*(.*)", line, re.DOTALL)
        if match:
            fields = _JS_SPACES.split(match.group(1).strip(_JS_SPACE))
            return len(fields) == 1 and fields[0] == str(own_pid)
    return False


def read_stat(root: str, pid: int) -> Optional[Stat]:
    text = _read(os.path.join(root, str(pid), "stat"))
    if text is None:
        return None
    # The command name (field 2) may hold spaces and parentheses, so the fields start after its last ')'.
    close = text.rfind(")")
    if close < 0:
        return None
    fields = text[close + 1:].strip(_JS_SPACE).split(" ")
    state = fields[0]
    index = _STAT_STARTTIME - _STAT_STATE
    ticks = fields[index] if index < len(fields) else ""
    if re.fullmatch("[A-Za-z]", state) and re.fullmatch("[0-9]+", ticks):
        return Stat(state, int(ticks))
    return None


def probe_pid(pid: int) -> str:
    """Signal 0: `absent` only on ESRCH, `present` on success or EPERM, otherwise `unknown`."""
    try:
        os.kill(pid, 0)
        return "present"
    except ProcessLookupError:
        return "absent"
    except PermissionError:
        return "present"
    except (OSError, OverflowError, TypeError, ValueError):
        return "unknown"


def read_facts(pid: int, root: Optional[str] = None, own_pid: Optional[int] = None) -> Facts:
    root = PROC_ROOT if root is None else root
    return Facts(
        read_scope(root),
        procfs_proven(root, os.getpid() if own_pid is None else own_pid),
        probe_pid(pid),
        read_stat(root, pid),
    )


def _format(scope: Scope, ticks: int) -> str:
    return "%s%s:%s:%s:%d" % (PREFIX, scope.boot_id, scope.pid_ns, scope.time_ns, ticks)


def sighting(facts: Facts) -> Tuple[str, Optional[str]]:
    """(`running`, its record), (`exited`, None) or (`unknown`, None)."""
    if facts.scope is None or not facts.procfs_proven or facts.signal == "unknown":
        return "unknown", None
    if facts.signal == "absent":
        return "exited", None
    if facts.stat is None:
        return "unknown", None
    if _GONE.fullmatch(facts.stat.state):
        return "exited", None
    if _RUNNING.fullmatch(facts.stat.state):
        return "running", _format(facts.scope, facts.stat.ticks)
    return "unknown", None


def decide(recorded: str, facts: Facts) -> str:
    record = _RECORD.fullmatch(recorded)
    if record is None:
        # A legacy `ps` start time or an unverifiable record: dead only when signal 0 proves the pid gone.
        return "dead" if not recorded.startswith(PREFIX) and facts.signal == "absent" else "unknown"
    boot_id, pid_ns, time_ns, ticks = record.group(1), record.group(2), record.group(3), int(record.group(4))
    scope = facts.scope
    if scope is None or scope.pid_ns != pid_ns or scope.time_ns != time_ns:
        return "unknown"
    if scope.boot_id != boot_id:
        return "dead"
    state, _ = sighting(facts)
    if state != "running":
        return "dead" if state == "exited" else "unknown"
    if facts.stat.ticks == ticks:
        return "alive"
    return "dead" if facts.stat.ticks > ticks else "unknown"


def identity_of(pid: int) -> Optional[str]:
    """The record for a pid /proc proves running, else None."""
    state, identity = sighting(read_facts(pid))
    return identity if state == "running" else None
