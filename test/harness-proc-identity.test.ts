import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { identitySource, sightProcess } from '../src/process-sighting';
import { fakeProcRoot, MODEL_CASES_PATH, modelProcSpec, readModelCases } from '../test-support/fake-proc';
import { recordFor } from '../test-support/proxy-identity';

const HARNESS = join(__dirname, '..', '..', 'harness');
const IDENTITY = join(HARNESS, 'qlb_proc_identity.py');
const HOLDER = 4242;
const LEGACY = 'Mon Nov 13 10:00:00 2023';

const temps: string[] = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Loads the harness scripts as modules and builds fake /proc roots the way `test-support/fake-proc.ts` does. */
const PRELUDE = `
import importlib.machinery, importlib.util, io, json, os, signal, subprocess, sys, tempfile, contextlib
HARNESS = ${JSON.stringify(HARNESS)}
def load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, os.path.join(HARNESS, file))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module
m = load("qlb_proc_identity", "qlb_proc_identity.py")
BOOT = "0f6c2a1e-4b7d-4e2a-9c3b-5d8e1f2a3b4c"
OTHER_BOOT = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
PID_NS, TIME_NS, OTHER_NS = "4026531836", "4026531834", "4026532001"
def ident(ticks, boot=BOOT, pid_ns=PID_NS, time_ns=TIME_NS):
    return "proc:%s:%s:%s:%d" % (boot, pid_ns, time_ns, ticks)
def fake_root(processes, boot=BOOT, pid_ns=PID_NS, time_ns=TIME_NS, nspid=None, comm="sleep"):
    root = tempfile.mkdtemp(prefix="qlb-fake-proc-")
    os.makedirs(os.path.join(root, "sys", "kernel", "random"))
    with open(os.path.join(root, "sys", "kernel", "random", "boot_id"), "w") as f: f.write(boot + "\\n")
    os.makedirs(os.path.join(root, "self", "ns"))
    if pid_ns is not None: os.symlink("pid:[%s]" % pid_ns, os.path.join(root, "self", "ns", "pid"))
    if time_ns is not None: os.symlink("time:[%s]" % time_ns, os.path.join(root, "self", "ns", "time"))
    with open(os.path.join(root, "self", "status"), "w") as f:
        f.write("Name:\\tpython3\\nNSpid:\\t%s\\nThreads:\\t1\\n" % (nspid or os.getpid()))
    for pid, (state, ticks) in processes.items():
        os.makedirs(os.path.join(root, str(pid)))
        middle = " ".join(str(i) for i in range(4, 22))
        with open(os.path.join(root, str(pid), "stat"), "w") as f:
            f.write("%d (%s) %s %s %d 1000 200\\n" % (pid, comm, state, middle, ticks))
    return root
def on_linux(script, root):
    """The script's Linux path, reading the fake /proc at root."""
    m.PROC_ROOT = root
    script.proc_reader = lambda: m
def sleeper():
    return subprocess.Popen(["sleep", "30"])
def gone_pid():
    child = sleeper()
    child.kill()
    child.wait()
    return child.pid
`;

function python(body: string, args: string[] = [], env: NodeJS.ProcessEnv = {}): Record<string, unknown> {
  const run = spawnSync('/usr/bin/python3', ['-c', `${PRELUDE}\n${body}`, ...args], {
    encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
}

describe('the harness /proc reader replays the process-identity model (SAN-388, G7)', () => {
  it('decides every committed model case as decideProcLiveness does', () => {
    const out = python(`
cases = json.load(open(sys.argv[1]))
bad = []
for c in cases:
    scope = None if None in (c["bootId"], c["pidNs"], c["timeNs"]) else m.Scope(c["bootId"], c["pidNs"], c["timeNs"])
    stat = None if c["stat"] is None else m.Stat(c["stat"]["state"], int(c["stat"]["ticks"]))
    facts = m.Facts(scope, c["procfsProven"], c["signal"], stat)
    state, identity = m.sighting(facts)
    seen = {"state": state, "lstart": identity} if state == "running" else {"state": state}
    if m.decide(c["recorded"], facts) != c["liveness"] or seen != c["sighting"]:
        bad.append(c)
print(json.dumps({"count": len(cases), "bad": bad[:3], "badCount": len(bad)}))
`, [join(process.cwd(), MODEL_CASES_PATH)]);
    assert.deepEqual(out, { count: readModelCases().length, bad: [], badCount: 0 });
    assert.equal(out.count, 564);
  });

  it('reads every case from a fake /proc, in every unreadable form, as the TS reader does', () => {
    const manifest = readModelCases().flatMap((entry) => [0, 1, 2, 3].map((form) => {
      const root = fakeProcRoot(modelProcSpec(entry, form, HOLDER));
      temps.push(root);
      return { root, form, recorded: entry.recorded, signal: entry.signal, liveness: entry.liveness, sighting: entry.sighting };
    }));
    const path = join(temp('qlb-proc-manifest-'), 'manifest.json');
    writeFileSync(path, JSON.stringify(manifest));
    const out = python(`
bad = []
entries = json.load(open(sys.argv[1]))
for e in entries:
    m.probe_pid = lambda pid, answer=e["signal"]: answer
    facts = m.read_facts(${HOLDER}, root=e["root"], own_pid=int(sys.argv[2]))
    state, identity = m.sighting(facts)
    seen = {"state": state, "lstart": identity} if state == "running" else {"state": state}
    if m.decide(e["recorded"], facts) != e["liveness"] or seen != e["sighting"]:
        bad.append(e)
print(json.dumps({"count": len(entries), "bad": bad[:3], "badCount": len(bad)}))
`, [path, String(process.pid)]);
    assert.deepEqual(out, { count: manifest.length, bad: [], badCount: 0 });
  });
});

describe('the wrapper on Linux sweeps a lease only on a proven-dead identity (SAN-388, G7)', () => {
  it('keeps and counts every lease it cannot prove dead, and reaps the proven-dead ones', () => {
    const out = python(`
w = load("qlbwrap", "claude")
alive = sleeper()
gone = gone_pid()
T = 5000
home = tempfile.mkdtemp(prefix="qlb-home-")
leases = {
    "same": (alive.pid, ident(T)),
    "legacy": (alive.pid, ${JSON.stringify(LEGACY)}),
    "empty": (alive.pid, ""),
    "not-text": (alive.pid, 7),
    "other-pid-ns": (alive.pid, ident(T, pid_ns=OTHER_NS)),
    "other-time-ns": (alive.pid, ident(T, time_ns=OTHER_NS)),
    "unverifiable": (alive.pid, "proc:unverifiable"),
    "newer-record": (alive.pid, ident(T + 1)),
    "reused-pid": (alive.pid, ident(T - 1)),
    "rebooted": (alive.pid, ident(T, boot=OTHER_BOOT)),
    "gone-legacy": (gone, ${JSON.stringify(LEGACY)}),
    "gone-proc": (gone, ident(T)),
}
for name, (pid, record) in leases.items():
    w.atomic_write(os.path.join(w.lease_dir(home), name), json.dumps({"pid": pid, "lstart": record}))
on_linux(w, fake_root({alive.pid: ("S", T)}))
reused = w.reap_leases(home)
kept = sorted(os.listdir(w.lease_dir(home)))
counted = len(w.live_leases(home))
on_linux(w, fake_root({alive.pid: ("S", T)}, time_ns=None))
blind = (w.reap_leases(home), sorted(os.listdir(w.lease_dir(home))))
w.atomic_write(os.path.join(w.lease_dir(home), "reused-pid"), json.dumps({"pid": alive.pid, "lstart": ident(T - 1)}))
on_linux(w, fake_root({alive.pid: ("S", T)}, nspid="%d\\t%d" % (os.getpid() + 7, os.getpid())))
unproven = (w.reap_leases(home), "reused-pid" in os.listdir(w.lease_dir(home)))
alive.kill()
print(json.dumps({"reused": reused, "kept": kept, "counted": counted, "blind": blind, "unproven": unproven}))
`);
    const kept = ['empty', 'legacy', 'newer-record', 'not-text', 'other-pid-ns', 'other-time-ns', 'same', 'unverifiable'];
    assert.deepEqual(out, { reused: true, kept, counted: kept.length, blind: [false, kept], unproven: [false, true] });
  });

  it('never signals or forgets a proxy whose identity is unknown', () => {
    const out = python(`
w = load("qlbwrap", "claude")
child = sleeper()
home = tempfile.mkdtemp(prefix="qlb-home-")
info_path = os.path.join(home, "proxy.json")
on_linux(w, fake_root({child.pid: ("S", 5000)}))
w.process_command = lambda pid: "node qlb proxy"
results = []
for record in [${JSON.stringify(LEGACY)}, ident(5000, pid_ns=OTHER_NS), "proc:unverifiable", ident(5001)]:
    info = {"pid": child.pid, "lstart": record, "startedBy": "wrapper"}
    w.atomic_write(info_path, json.dumps(info))
    results.append(w.sigterm_proxy(info, info_path))
alive = child.poll() is None
child.kill()
print(json.dumps({"results": results, "alive": alive, "kept": os.path.exists(info_path)}))
`);
    assert.deepEqual(out, { results: [false, false, false, false], alive: true, kept: true });
  });

  it('records its own lease identity from /proc, past a command name holding ")", and refuses when /proc cannot prove it', () => {
    const out = python(`
w = load("qlbwrap", "claude")
on_linux(w, fake_root({os.getpid(): ("R", 77)}, comm="qlb) Z 1 2 (x"))
proven = w.process_identity(os.getpid())
on_linux(w, fake_root({os.getpid(): ("R", 77)}, nspid="1 %d" % os.getpid()))
unproven = w.process_identity(os.getpid())
err = io.StringIO()
with contextlib.redirect_stderr(err):
    code = w.intercepted([])
print(json.dumps({"proven": proven, "unproven": unproven, "code": code, "err": err.getvalue()}))
`, [], { QLB_HOME: temp('qlb-wrapper-home-') });
    assert.deepEqual(out, {
      proven: 'proc:0f6c2a1e-4b7d-4e2a-9c3b-5d8e1f2a3b4c:4026531836:4026531834:77',
      unproven: null,
      code: 1,
      err: "qlb wrapper: cannot read this process's start time (/proc did not prove it)\n",
    });
  });
});

describe('qlb-proxy-token on Linux prints a token only for a proven-alive proxy (SAN-388, G7)', () => {
  it('refuses every identity it cannot prove alive, a legacy ps start time included', () => {
    const out = python(`
t = load("qlbtoken", "qlb-proxy-token")
child = sleeper()
gone = gone_pid()
ps_start = subprocess.check_output(["ps", "-p", str(child.pid), "-o", "lstart="], text=True).strip()
home = tempfile.mkdtemp(prefix="qlb-home-")
info_path = os.path.join(home, "proxy.json")
os.environ["QLB_HOME"] = home
os.environ["QLB_PROXY_INFO_PATH"] = info_path
proven = fake_root({child.pid: ("S", 5000)})
unproven = fake_root({child.pid: ("S", 5000)}, nspid="%d\\t%d" % (os.getpid() + 7, os.getpid()))
cases = [
    ("alive", proven, child.pid, ident(5000)),
    ("ps-start", proven, child.pid, ps_start),
    ("empty", proven, child.pid, ""),
    ("other-pid-ns", proven, child.pid, ident(5000, pid_ns=OTHER_NS)),
    ("newer-record", proven, child.pid, ident(5001)),
    ("unverifiable", proven, child.pid, "proc:unverifiable"),
    ("reused-pid", proven, child.pid, ident(4999)),
    ("unproven-procfs", unproven, child.pid, ident(5000)),
    ("gone", proven, gone, ident(5000)),
]
results = {}
for name, root, pid, record in cases:
    on_linux(t, root)
    with open(info_path, "w") as f: json.dump({"token": "tok-" + name, "pid": pid, "lstart": record}, f)
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = t.main()
    results[name] = [code, out.getvalue()]
child.kill()
print(json.dumps(results))
`);
    assert.deepEqual(out, {
      alive: [0, 'tok-alive\n'],
      'ps-start': [1, ''],
      empty: [1, ''],
      'other-pid-ns': [1, ''],
      'newer-record': [1, ''],
      unverifiable: [1, ''],
      'reused-pid': [1, ''],
      'unproven-procfs': [1, ''],
      gone: [1, ''],
    });
  });
});

describe('macOS never loads the /proc reader (SAN-388, G7)', () => {
  it('the token helper runs without it on macOS and fails closed without it on Linux', async () => {
    const dir = temp('qlb-harness-copy-');
    copyFileSync(join(HARNESS, 'qlb-proxy-token'), join(dir, 'qlb-proxy-token'));
    const info = join(dir, 'proxy.json');
    writeFileSync(info, JSON.stringify({ token: 'tok', pid: process.pid, lstart: await recordFor(process.pid) }));
    const run = spawnSync('/usr/bin/python3', [join(dir, 'qlb-proxy-token')], {
      encoding: 'utf8', env: { ...process.env, QLB_HOME: dir, QLB_PROXY_INFO_PATH: info },
    });
    if (identitySource() === 'ps') {
      assert.deepEqual([run.status, run.stdout], [0, 'tok\n'], run.stderr);
    } else {
      assert.notEqual(run.status, 0);
      assert.equal(run.stdout, '');
    }
  });
});

describe('on Linux, real processes (SAN-388, G7)', { skip: process.platform !== 'linux' && 'reads the real /proc' }, () => {
  it('the harness writes the identity the TS reader writes, and decides a real child as the rules say', async () => {
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      const seen = await sightProcess(child.pid!, { source: 'proc' });
      assert.equal(seen.state, 'running');
      const record = (seen as { lstart: string }).lstart;
      const ticks = BigInt(record.slice(record.lastIndexOf(':') + 1));
      const prefix = record.slice(0, record.lastIndexOf(':') + 1);
      const [, boot, , timeNs] = record.split(':');
      const out = python(`
pid = int(sys.argv[1])
decide = lambda record: m.decide(record, m.read_facts(pid))
print(json.dumps({
    "identity": m.identity_of(pid),
    "same": decide(sys.argv[2]),
    "reused": decide(sys.argv[3]),
    "newer": decide(sys.argv[4]),
    "otherNs": decide(sys.argv[5]),
    "legacy": decide(${JSON.stringify(LEGACY)}),
}))
`, [String(child.pid), record, `${prefix}${ticks - 1n}`, `${prefix}${ticks + 1n}`, `proc:${boot}:1:${timeNs}:${ticks}`]);
      assert.deepEqual(out, { identity: record, same: 'alive', reused: 'dead', newer: 'unknown', otherNs: 'unknown', legacy: 'unknown' });
    } finally {
      child.kill('SIGKILL');
    }
    await new Promise((resolve) => child.once('exit', resolve));
    const gone = python(`print(json.dumps({"verdict": m.decide(${JSON.stringify(LEGACY)}, m.read_facts(int(sys.argv[1])))}))`, [String(child.pid)]);
    assert.deepEqual(gone, { verdict: 'dead' });
  });
});
