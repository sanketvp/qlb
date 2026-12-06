import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import childProcess = require('node:child_process');
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';

import { waitForOwnPid } from '../test-support/own-pid';
import { portableLockf } from '../test-support/portable-lockf';

import {
  KEYCHAIN_LOCKF_BIN,
  KEYCHAIN_UNBOUNDED_DEADLINE,
  KEYCHAIN_WAIT_SCRIPT,
  KeychainClientDisabledInTests,
  KeychainClientNotStarted,
  KeychainRequestStillWaiting,
  isKeychainServiceBusy,
  keychainClientEnv,
  keychainClientExec,
  keychainLockForService,
  keychainRequestFromArgv,
  keychainWrapperOutcome,
  keychainWaitKey,
  runKeychainClientSync,
  validateRequest,
  type KeychainExecFn,
} from '../src/keychain-client';

/* S1 lockf check mapping: (a,b) fast/status; (c,d,e,f) timeout lifecycle;
 * (g,h,i,j,k) test-mode and secret transport; (q) QLB death; (r) foreign
 * wrapper signal; (s) lock modes; lockf: concurrency, exit-75 distinction,
 * busy probe, and pipe-held timeout.
 */
const positiveExecutor: KeychainExecFn = <T extends 'utf8' | 'buffer' = 'utf8'>(
  _file: string, _args: readonly string[], options: { keychainKind: 'security' | 'helper'; timeout: number; maxBuffer?: number; encoding?: T },
) => (options.encoding === 'buffer' ? Buffer.alloc(0) : '') as T extends 'buffer' ? Buffer : string;
void positiveExecutor;
if (false) {
  // @ts-expect-error keychainKind is mandatory for every executor.
  keychainClientExec('/tmp/no-client', [], { timeout: 1 });
}

/** A deadline no healthy request reaches, for steps that only need a loaded machine to start a process in time. */
const SLOW_START_MS = 30_000;

function state(): { home: string; dir: string; lockfPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-nokill-fake-'));
  return { home: mkdtempSync(join(tmpdir(), 'qlb-nokill-home-')), dir, lockfPath: portableLockf(dir) };
}

function withState<T>(s: ReturnType<typeof state>, fn: () => T): T {
  const old = { QLB_TEST_MODE: process.env.QLB_TEST_MODE, QLB_HOME: process.env.QLB_HOME, HOME: process.env.HOME };
  const restore = () => {
    for (const [key, value] of Object.entries(old)) value === undefined ? delete process.env[key] : process.env[key] = value;
  };
  Object.assign(process.env, { QLB_TEST_MODE: '1', QLB_HOME: s.home, HOME: s.home });
  try {
    const value = fn();
    if (value && typeof (value as { finally?: unknown }).finally === 'function') {
      return (value as unknown as Promise<unknown>).finally(restore) as T;
    }
    restore();
    return value;
  } catch (err) {
    restore();
    throw err;
  }
}

function fake(s: ReturnType<typeof state>, body: string, name = 'security-fake'): string {
  const path = join(s.dir, name);
  writeFileSync(path, `#!/bin/sh\nset -eu\nd=$(dirname "$0")\n${body}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function request(s: ReturnType<typeof state>, file: string, service: string, timeoutMs = 2_000, account = '') {
  const args = ['find-generic-password', '-s', service];
  if (account) args.push('-a', account);
  return keychainRequestFromArgv('security', file, args, { timeoutMs, encoding: 'utf8', lockfPath: s.lockfPath });
}

function lockPath(home: string, service: string): string {
  return join(home, '.qlb', 'keychain-locks', `${createHash('sha256').update(keychainWaitKey(service)).digest('hex')}.lock`);
}

function waitFor(path: string, timeoutMs = 1_500): void {
  const until = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < until) spawnSync('/bin/sh', ['-c', 'sleep 0.02']);
  assert.ok(existsSync(path), `expected ${path}`);
}

function waitForFree(s: ReturnType<typeof state>, service: string, timeoutMs = 2_000): void {
  const until = Date.now() + timeoutMs;
  while (isKeychainServiceBusy(service, { lockfPath: s.lockfPath }) && Date.now() < until) spawnSync('/bin/sh', ['-c', 'sleep 0.02']);
  assert.equal(isKeychainServiceBusy(service, { lockfPath: s.lockfPath }), false);
}

function killOwn(path: string): void {
  const pid = waitForOwnPid(path);
  if (pid !== undefined) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* process already exited */ }
  }
}

function spawnPassThrough(lock: ReturnType<typeof keychainLockForService>, file: string, args: string[], input: string): Promise<{ status: number | null; signal: NodeJS.Signals | null; fd3: Buffer; stderr: string }> {
  const child = spawn(lock.outerFile, [...lock.outerArgsPrefix, 'p', KEYCHAIN_UNBOUNDED_DEADLINE, file, ...args], {
    detached: true,
    stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
    env: keychainClientEnv(),
  });
  const fd3: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdio[3]!.on('data', (chunk: Buffer) => fd3.push(chunk));
  child.stderr!.on('data', (chunk: Buffer) => stderr.push(chunk));
  child.stdin!.on('error', () => {});
  child.stdin!.end(input);
  return new Promise((resolve) => child.once('close', (status, signal) => resolve({
    status,
    signal,
    fd3: Buffer.concat(fd3),
    stderr: Buffer.concat(stderr).toString('utf8'),
  })));
}


it('uses the native lockf on darwin', () => {
  if (process.platform === 'darwin') {
    const s = state();
    assert.equal(portableLockf(s.dir), KEYCHAIN_LOCKF_BIN);
  }
});

describe('keychain client lockf runner', () => {
  it('reads the wait-script clock in milliseconds when date misreads %3N', () => {
    if (existsSync(KEYCHAIN_LOCKF_BIN)) return;
    const dir = mkdtempSync(join(tmpdir(), 'qlb-lockf-clock-'));
    try {
      const lockfPath = portableLockf(dir);
      const broken = join(dir, 'broken-bin');
      mkdirSync(broken, { mode: 0o700 });
      const brokenDate = join(broken, 'date');
      writeFileSync(brokenDate, "#!/bin/sh\nprintf '%s\\n' 1794343558865895271\n", { mode: 0o700 });
      chmodSync(brokenDate, 0o700);
      const out = join(dir, 'now');
      const lock = join(dir, 'lock');
      writeFileSync(lock, '');
      const started = Date.now();
      const result = spawnSync(lockfPath, ['-k', '-t', '0', lock, '/bin/sh', '-c', 'date +%s%3N > "$1"', 'clock', out], {
        env: { PATH: `${broken}:/usr/bin:/bin`, LC_ALL: 'C', TZ: 'UTC' },
      });
      assert.equal(result.status, 0);
      const stamp = readFileSync(out, 'utf8').trim();
      assert.equal(/^\d{13}$/.test(stamp), true);
      assert.ok(Math.abs(Number(stamp) - started) < 2_000);
      assert.equal(readFileSync(join(dir, 'hires-date', 'date'), 'utf8').includes('Time::HiRes'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed before spawn for an unsupported busy-probe lockf and spawns once for portable lockf', () => {
    const s = state();
    withState(s, () => {
      const spawnMock = mock.method(childProcess, 'spawnSync');
      try {
        assert.equal(isKeychainServiceBusy('s', { lockfPath: '/usr/local/bin/lockf' }), true);
        assert.equal(spawnMock.mock.callCount(), 0);
        assert.equal(isKeychainServiceBusy('s2', { lockfPath: portableLockf(s.dir) }), false);
        assert.equal(spawnMock.mock.callCount(), 1);
      } finally {
        spawnMock.mock.restore();
      }
    });
  });
  it('(a,b,s) returns fast output, preserves client status, and creates a permanent private lock file', () => {
    const s = state();
    withState(s, () => {
      const good = fake(s, 'printf "v\\n"');
      assert.equal(runKeychainClientSync(request(s, good, 'svc-fast')), 'v\n');
      const missing = fake(s, 'echo "could not be found" >&2\nexit 44', 'missing');
      assert.throws(() => runKeychainClientSync(request(s, missing, 'svc-missing')), (err: unknown) => {
        const e = err as Error & { status?: number };
        assert.equal(e.status, 44); assert.match(e.message, /could not be found/); assert.doesNotMatch(e.message, /svc-missing/); return true;
      });
      const path = lockPath(s.home, 'svc-fast');
      assert.equal(statSync(join(s.home, '.qlb', 'keychain-locks')).mode & 0o777, 0o700);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(existsSync(path), true, 'lock file is deliberately never deleted');
      const lock = keychainLockForService('svc-fast');
      assert.equal(lock.outerFile, '/bin/sh');
      assert.deepEqual(lock.outerArgsPrefix.slice(0, 2), ['-c', KEYCHAIN_WAIT_SCRIPT]);
    });
  });

  it('(S1b a) reports a non-private lock directory as not-started without running a client', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'echo ran > "$d/non-private-ran"');
      const directory = join(s.home, '.qlb', 'keychain-locks');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o755);
      const expected = 'Keychain request for svc-a was not started: lock directory is not private';
      for (const action of [
        () => runKeychainClientSync(request(s, client, 'svc-a')),
        () => keychainLockForService('svc-a'),
      ]) {
        assert.throws(action, (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'EQLBKEYCHAINNOTSTARTED');
          assert.equal((err as Error).message, expected);
          return true;
        });
      }
      assert.equal(existsSync(join(s.dir, 'non-private-ran')), false);
    });
  });

  it('(S1b b) reports a symlinked lock directory as not-started without running a client', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'echo ran > "$d/symlink-ran"');
      mkdirSync(join(s.home, '.qlb'), { mode: 0o700 });
      symlinkSync(s.dir, join(s.home, '.qlb', 'keychain-locks'));
      const expected = 'Keychain request for svc-link was not started: lock directory is not private';
      for (const action of [
        () => runKeychainClientSync(request(s, client, 'svc-link')),
        () => keychainLockForService('svc-link'),
      ]) {
        assert.throws(action, (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'EQLBKEYCHAINNOTSTARTED');
          assert.equal((err as Error).message, expected);
          return true;
        });
      }
      assert.equal(existsSync(join(s.dir, 'symlink-ran')), false);
      assert.equal(isKeychainServiceBusy('svc-link', { lockfPath: s.lockfPath }), true, 'the display probe fails closed');
    });
  });

  it('(S1b c) reports a lock-file open failure as not-started without running a client', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'echo ran > "$d/open-failure-ran"');
      const directory = join(s.home, '.qlb', 'keychain-locks');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      chmodSync(directory, 0o700);
      symlinkSync('/dev/null', lockPath(s.home, 'svc-c'));
      assert.throws(() => runKeychainClientSync(request(s, client, 'svc-c')), (err: unknown) => {
        assert.equal((err as { code?: unknown }).code, 'EQLBKEYCHAINNOTSTARTED');
        assert.equal((err as Error).message, 'Keychain request for svc-c was not started: lock file could not be opened');
        return true;
      });
      assert.equal(existsSync(join(s.dir, 'open-failure-ran')), false);
    });
  });

  it('rejects production executable, subcommand, and lockf overrides in a child without spawning a client', () => {
    const leaf = join(process.cwd(), 'dist-test', 'src', 'keychain-client.js');
    const invoke = (requestValue: unknown): string => {
      const env = { ...process.env };
      delete env.QLB_TEST_MODE;
      const result = spawnSync(process.execPath, ['-e', `const m=require(process.argv[1]);try{m.validateRequest(JSON.parse(process.argv[2]));process.stdout.write('accepted')}catch(e){process.stdout.write(String(e.code||e.name))}`, leaf, JSON.stringify(requestValue)], { encoding: 'utf8', env });
      assert.equal(result.status, 0);
      return result.stdout;
    };
    const base = { kind: 'security', file: '/usr/bin/security', args: ['find-generic-password', '-s', 'svc-production'], item: { service: 'svc-production', account: '' }, timeoutMs: 100, encoding: 'utf8' };
    assert.equal(invoke({ ...base, file: '/tmp/not-security' }), 'EQLBKEYCHAINNOTSTARTED');
    assert.equal(invoke({ ...base, args: ['not-allowed', '-s', 'svc-production'] }), 'EQLBKEYCHAINNOTSTARTED');
    assert.equal(invoke({ ...base, lockfPath: '/tmp/not-lockf' }), 'EQLBKEYCHAINNOTSTARTED');
  });

  it('binds the lock service to the exact client arguments', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'exit 0');
      const base = request(s, client, 'svc-args');
      assert.throws(() => validateRequest({ ...base, item: { service: 'svc-other', account: '' } }), KeychainClientNotStarted);
      assert.throws(() => validateRequest({ ...base, args: ['find-generic-password', '-s', 'svc-args', '-s', 'svc-other'] }), KeychainClientNotStarted);
      assert.throws(() => validateRequest({ kind: 'helper', file: client, args: ['delete', 'svc-args', 'acct', 'extra'], item: { service: 'svc-args', account: 'acct' }, timeoutMs: 100, encoding: 'utf8' }), KeychainClientNotStarted);
      assert.throws(() => validateRequest({ kind: 'helper', file: client, args: ['delete', 'svc-args', 'acct'], secretHex: '6869', item: { service: 'svc-args', account: 'acct' }, timeoutMs: 100, encoding: 'utf8' }), /async runner/);
    });
  });

  it('distinguishes lockf exit 75 from a real client exit 75 by the fd-3 sentinel', async () => {
    const s = state();
    await withState(s, async () => {
      // Each request below finishes as soon as its client or lockf exits; the long deadline only keeps a loaded
      // machine's slow process start from expiring it first.
      const status75 = fake(s, 'exit 75');
      assert.throws(() => runKeychainClientSync(request(s, status75, 'svc-client-75', SLOW_START_MS)), (err: unknown) => {
        assert.equal((err as { status?: unknown }).status, 75);
        assert.equal(err instanceof KeychainRequestStillWaiting, false);
        return true;
      });
      const hold = fake(s, 'echo $$ > "$d/pid"\nexec sleep 60', 'hold');
      const held = spawnPassThrough(keychainLockForService('svc-lock-75', { lockfPath: s.lockfPath }), hold, ['find-generic-password', '-s', 'svc-lock-75'], '');
      try {
        waitFor(join(s.dir, 'pid'), SLOW_START_MS);
        assert.throws(() => runKeychainClientSync(request(s, status75, 'svc-lock-75', SLOW_START_MS)), KeychainRequestStillWaiting);
      } finally { killOwn(join(s.dir, 'pid')); }
      await held;
    });
  });

  it('classifies a pre-start deadline as not-started and preserves unknown timeout writes', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'echo client-ran > "$d/client-ran"');
      const expiredLockf = fake(s, `shell=$5
flag=$6
script=$7
name=$8
mode=$9
shift 10
exec "$shell" "$flag" "$script" "$name" "$mode" 0 "$@"`, 'expired-lockf');
      const expired = { ...request(s, client, 'svc-expired'), lockfPath: expiredLockf };
      assert.throws(() => runKeychainClientSync(expired), (err: unknown) => {
        assert.equal(err instanceof KeychainClientNotStarted, true);
        assert.equal((err as { writeOutcome?: unknown }).writeOutcome, undefined);
        return true;
      });
      assert.equal(existsSync(join(s.dir, 'client-ran')), false);
      const hold = fake(s, 'echo $$ > "$d/write-pid"\nsleep 20', 'write-hold');
      try {
        const write = keychainRequestFromArgv('security', hold, ['add-generic-password', '-s', 'svc-write-timeout', '-X', '6869'], { timeoutMs: 250, lockfPath: s.lockfPath });
        assert.throws(() => runKeychainClientSync(write), (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'ETIMEDOUT');
          assert.equal((err as { writeOutcome?: unknown }).writeOutcome, 'unknown');
          return true;
        });
        waitFor(join(s.dir, 'write-pid'));
      } finally { killOwn(join(s.dir, 'write-pid')); }
    });
  });

  it('names non-75 lockf failures rather than calling them still-waiting', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'exit 0');
      const failingLockf = fake(s, 'exit 73', 'failing-lockf');
      assert.throws(() => runKeychainClientSync({ ...request(s, client, 'svc-lockf-failure'), lockfPath: failingLockf }), (err: unknown) => {
        assert.equal(err instanceof KeychainRequestStillWaiting, false);
        assert.equal((err as { code?: unknown }).code, 'EQLBKEYCHAINWRAPPERNOPROOF');
        return true;
      });
    });
  });

  it('closes the fd-3 sentinel pipe before execing the client', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, `if ( : >&3 ) 2>/dev/null; then echo open > "$d/fd3"; else echo closed > "$d/fd3"; fi`);
      assert.equal(runKeychainClientSync(request(s, client, 'svc-fd3')), '');
      assert.equal(readFileSync(join(s.dir, 'fd3'), 'utf8').trim(), 'closed');
    });
  });

  it('(c,d,e,f) times out without signalling the client, blocks only its service, and releases after its exit', () => {
    const s = state();
    withState(s, () => {
      const hold = fake(s, `trap 'echo signal > "$d/signalled"' TERM HUP INT
echo $$ > "$d/pid"
echo run >> "$d/runs"
sleep 20`);
      const fast = fake(s, 'printf recovered', 'fast');
      try {
        const began = Date.now();
        assert.throws(() => runKeychainClientSync(request(s, hold, 'svc-timeout', 300)), (err: unknown) => (err as { code?: unknown }).code === 'ETIMEDOUT');
        assert.ok(Date.now() - began < 1_800);
        waitFor(join(s.dir, 'pid'));
        assert.equal(isKeychainServiceBusy('svc-timeout', { lockfPath: s.lockfPath }), true);
        const retry = Date.now();
        assert.throws(() => runKeychainClientSync(request(s, fast, 'svc-timeout')), KeychainRequestStillWaiting);
        assert.ok(Date.now() - retry < 300);
        assert.equal(runKeychainClientSync(request(s, fast, 'svc-other')), 'recovered');
        killOwn(join(s.dir, 'pid'));
        waitForFree(s, 'svc-timeout');
        assert.equal(existsSync(join(s.dir, 'signalled')), false);
        assert.equal(runKeychainClientSync(request(s, fast, 'svc-timeout')), 'recovered');
      } finally { killOwn(join(s.dir, 'pid')); }
    });
  });

  it('uses one service lock for service-only and account-qualified requests in both directions', () => {
    const s = state();
    withState(s, () => {
      const hold = fake(s, 'echo $$ > "$d/pid"\nsleep 20');
      const fast = fake(s, 'printf ok', 'fast');
      try {
        assert.throws(() => runKeychainClientSync(request(s, hold, 'svc-scope', 250)), (err: unknown) => (err as { code?: unknown }).code === 'ETIMEDOUT');
        waitFor(join(s.dir, 'pid'));
        assert.throws(() => runKeychainClientSync(request(s, fast, 'svc-scope', 500, 'acct')), KeychainRequestStillWaiting);
        killOwn(join(s.dir, 'pid')); waitForFree(s, 'svc-scope');
        assert.throws(() => runKeychainClientSync(request(s, hold, 'svc-scope', 250, 'acct')), (err: unknown) => (err as { code?: unknown }).code === 'ETIMEDOUT');
        assert.throws(() => runKeychainClientSync(request(s, fast, 'svc-scope')), KeychainRequestStillWaiting);
      } finally { killOwn(join(s.dir, 'pid')); }
    });
  });

  it('(g,h,i,j,k) refuses real clients and keeps the write hex off lockf and shell argv', () => {
    const s = state();
    withState(s, () => {
      assert.throws(() => runKeychainClientSync(request(s, '/usr/bin/security', 'svc-disabled')), KeychainClientDisabledInTests);
      assert.equal(existsSync(join(s.home, '.qlb', 'keychain-locks')), false);
      const realHelper = fake(s, 'exit 0', 'qlb-keychain-helper');
      assert.throws(() => runKeychainClientSync(keychainRequestFromArgv('helper', realHelper, ['delete', 's', 'a'], { timeoutMs: 10, lockfPath: s.lockfPath })), KeychainClientDisabledInTests);
      const writer = fake(s, 'printf "%s\\n" "$@" > "$d/argv"\nps -o args= -p "$PPID" > "$d/lockf-args"\nouter=$(ps -o ppid= -p "$PPID" | tr -d " ")\nps -o args= -p "$outer" > "$d/outer-shell-args"\ncat > "$d/stdin"');
      // a-f letters, so a decimal millisecond deadline cannot contain this secret.
      const writeHex = 'deadbeefcafebabe';
      assert.equal(runKeychainClientSync(keychainRequestFromArgv('security', writer, ['add-generic-password', '-a', 'acct', '-s', 'svc-write', '-X', writeHex], { timeoutMs: 2_000, lockfPath: s.lockfPath })), '');
      assert.match(readFileSync(join(s.dir, 'argv'), 'utf8'), new RegExp(`-X\\n${writeHex}\\n$`));
      assert.doesNotMatch(readFileSync(join(s.dir, 'lockf-args'), 'utf8'), new RegExp(writeHex));
      assert.doesNotMatch(readFileSync(join(s.dir, 'outer-shell-args'), 'utf8'), new RegExp(writeHex));
      assert.equal(readFileSync(join(s.dir, 'stdin'), 'utf8'), '');
      assert.equal(spawnSync('/usr/bin/grep', ['-R', '-l', writeHex, join(s.home, '.qlb', 'keychain-locks')], { stdio: 'ignore' }).status, 1);
      assert.throws(() => runKeychainClientSync({ ...request(s, writer, 'svc-direct'), args: ['find-generic-password', '-UXoops'] }), KeychainClientNotStarted);
      assert.throws(() => runKeychainClientSync({ ...request(s, writer, 'svc-direct'), secretHex: '6869', args: ['add-generic-password', '-w', '6869'] }), KeychainClientNotStarted);
      assert.throws(() => runKeychainClientSync({ kind: 'helper', file: writer, args: ['set', 's', 'a'], item: { service: 's', account: 'a' }, timeoutMs: 10, encoding: 'utf8' }), /async runner/);
      assert.throws(() => keychainRequestFromArgv('security', writer, ['add-generic-password', '-s', 'x', '-X', '00', '-X', '00'], { timeoutMs: 1 }), KeychainClientNotStarted);
      assert.throws(() => keychainRequestFromArgv('security', writer, ['add-generic-password', '-s', 'x', '-w', '00'], { timeoutMs: 1 }), KeychainClientNotStarted);
    });
  });

  it('(j) consumes only the write hex line and gives the client /dev/null stdin', () => {
    const s = state();
    withState(s, () => {
      const writer = fake(s, 'cat > "$d/stdin-rest"');
      const lock = keychainLockForService('svc-pipe');
      const direct = spawnSync('/bin/sh', ['-c', KEYCHAIN_WAIT_SCRIPT, 'qlb-keychain-wait', s.lockfPath, lock.lockPath, 'w', String(Date.now() + 5_000), writer], { input: '6869\nTRAILER\n', encoding: 'utf8' });
      assert.equal(direct.status, 0);
      assert.equal(readFileSync(join(s.dir, 'stdin-rest'), 'utf8'), '');
    });
  });

  it('atomically allows exactly one of two concurrent QLB processes to start a service client', async () => {
    const s = state();
    const runner = fake(s, 'echo started >> "$d/started"\nsleep 0.5');
    const caller = join(s.dir, 'caller.cjs');
    const leaf = join(process.cwd(), 'dist-test', 'src', 'keychain-client.js');
    writeFileSync(caller, `const m=require(process.argv[2]);try{m.runKeychainClientSync(m.keychainRequestFromArgv('security',process.argv[3],['find-generic-password','-s','svc-race'],{timeoutMs:2000,lockfPath:process.argv[4]}));process.stdout.write('ok')}catch(e){process.stdout.write(String(e.reason||e.code))}`);
    const env = { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: s.home, HOME: s.home };
    const calls = [spawn(process.execPath, [caller, leaf, runner, s.lockfPath], { env }), spawn(process.execPath, [caller, leaf, runner, s.lockfPath], { env })];
    const result = await Promise.all(calls.map((call) => new Promise<string>((resolve) => { let out = ''; call.stdout.on('data', (chunk) => { out += chunk; }); call.once('close', () => resolve(out)); })));
    assert.deepEqual(result.sort(), ['ok', 'still-waiting']);
    assert.equal(readFileSync(join(s.dir, 'started'), 'utf8').trim().split('\n').length, 1);
  });

  it('(q) keeps lockf holding the service lock after the QLB process is SIGKILLed, then releases it', async () => {
    const s = state();
    const runner = fake(s, 'echo $$ > "$d/pid"\necho started > "$d/started"\nsleep 20');
    const caller = join(s.dir, 'die.cjs');
    const leaf = join(process.cwd(), 'dist-test', 'src', 'keychain-client.js');
    writeFileSync(caller, `const m=require(process.argv[2]);m.runKeychainClientSync(m.keychainRequestFromArgv('security',process.argv[3],['find-generic-password','-s','svc-death'],{timeoutMs:10000,lockfPath:process.argv[4]}));`);
    const child = spawn(process.execPath, [caller, leaf, runner, s.lockfPath], { env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: s.home, HOME: s.home }, stdio: 'ignore' });
    try {
      waitFor(join(s.dir, 'started'));
      process.kill(child.pid!, 'SIGKILL');
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
      assert.equal(withState(s, () => isKeychainServiceBusy('svc-death', { lockfPath: s.lockfPath })), true);
      killOwn(join(s.dir, 'pid'));
      withState(s, () => waitForFree(s, 'svc-death'));
    } finally { killOwn(join(s.dir, 'pid')); }
  });

  it('(r) retains the lock after a foreign outer-wrapper SIGKILL until the client exits', async () => {
    const s = state();
    const runner = fake(s, 'outer=$(ps -o ppid= -p "$PPID" | tr -d " ")\necho "$outer" > "$d/outer"\nsleep 1');
    const caller = join(s.dir, 'foreign.cjs');
    const leaf = join(process.cwd(), 'dist-test', 'src', 'keychain-client.js');
    writeFileSync(caller, `const m=require(process.argv[2]);try{m.runKeychainClientSync(m.keychainRequestFromArgv('security',process.argv[3],['add-generic-password','-s','svc-foreign','-X','6869'],{timeoutMs:5000,lockfPath:process.argv[4]}))}catch(e){process.stdout.write(String(e.code||'')+':'+String(e.writeOutcome||''))}`);
    const child = spawn(process.execPath, [caller, leaf, runner, s.lockfPath], { env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: s.home, HOME: s.home } });
    waitFor(join(s.dir, 'outer'));
    const outer = waitForOwnPid(join(s.dir, 'outer'));
    assert.ok(outer !== undefined, 'the fake recorded its outer wrapper pid');
    process.kill(outer, 'SIGKILL');
    assert.equal(withState(s, () => isKeychainServiceBusy('svc-foreign', { lockfPath: s.lockfPath })), true);
    const output = await new Promise<string>((resolve) => { let out = ''; child.stdout.on('data', (chunk) => { out += chunk; }); child.once('close', () => resolve(out)); });
    assert.equal(output, 'EQLBKEYCHAINWRAPPERSIGNALLED:unknown');
    withState(s, () => waitForFree(s, 'svc-foreign', 2_500));
  });

  it('returns within timeout while a fake holds stdout open, leaving it unsignalled', () => {
    const s = state();
    withState(s, () => {
      const hold = fake(s, `trap 'echo signal > "$d/signalled"' TERM HUP INT
echo $$ > "$d/pid"
sleep 20`);
      try {
        const began = Date.now();
        assert.throws(() => runKeychainClientSync(request(s, hold, 'svc-pipe-timeout', 300)), (err: unknown) => (err as { code?: unknown }).code === 'ETIMEDOUT');
        assert.ok(Date.now() - began < 1_800);
        waitFor(join(s.dir, 'pid'));
        assert.equal(existsSync(join(s.dir, 'signalled')), false);
      } finally { killOwn(join(s.dir, 'pid')); }
    });
  });

  it('(S1a a) runs dump-keychain under its command lock key', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'printf "dump output"');
      const dump = keychainRequestFromArgv('security', client, ['dump-keychain'], { timeoutMs: 2_000, lockfPath: s.lockfPath });
      assert.equal(runKeychainClientSync(dump), 'dump output');
    });
  });

  it('(S1a b) fails a concurrent dump-keychain request quickly without starting it', { timeout: 30_000 }, () => {
    const s = state();
    withState(s, () => {
      const holder = fake(s, 'echo $$ > "$d/dump-pid"\necho run >> "$d/dump-runs"\nsleep 8', 'dump-holder');
      const second = fake(s, 'echo run >> "$d/second-dump-runs"\nprintf unexpected', 'dump-second');
      const service = 'cmd:dump-keychain';
      try {
        const began = Date.now();
        const first = keychainRequestFromArgv('security', holder, ['dump-keychain'], { timeoutMs: 300, lockfPath: s.lockfPath });
        assert.throws(() => runKeychainClientSync(first), (err: unknown) => (err as { code?: unknown }).code === 'ETIMEDOUT');
        const timedOutIn = Date.now() - began;
        assert.ok(timedOutIn >= 200 && timedOutIn < 3_300);
        waitFor(join(s.dir, 'dump-pid'));
        const retry = Date.now();
        const duplicate = keychainRequestFromArgv('security', second, ['dump-keychain'], { timeoutMs: 2_000, lockfPath: s.lockfPath });
        assert.throws(() => runKeychainClientSync(duplicate), (err: unknown) => {
          assert.ok(err instanceof KeychainRequestStillWaiting);
          assert.equal(err.message, 'a Keychain request for cmd:dump-keychain is still waiting for an answer');
          return true;
        });
        assert.ok(Date.now() - retry < 2_000);
        assert.equal(existsSync(join(s.dir, 'second-dump-runs')), false);
        waitForFree(s, service, 20_000);
      } finally { killOwn(join(s.dir, 'dump-pid')); }
    });
  });

  it('(S1a c) rejects any dump-keychain argument before starting the client', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'echo run >> "$d/dump-with-args-runs"');
      for (const extra of [['-s', 'x'], ['-d'], ['-i'], ['/tmp/other.keychain']]) {
        const invalid = keychainRequestFromArgv('security', client, ['dump-keychain', ...extra], { timeoutMs: 2_000, lockfPath: s.lockfPath });
        // The message proves the dump-keychain branch refused it, not the later item/service mismatch check.
        assert.throws(() => runKeychainClientSync(invalid), (err: unknown) => err instanceof KeychainClientNotStarted && /dump-keychain takes no arguments/.test((err as Error).message));
      }
      assert.equal(existsSync(join(s.dir, 'dump-with-args-runs')), false);
    });
  });
});

describe('S2r write outcome classification', () => {
  it('marks every synchronous write subcommand unknown when the wrapper cannot prove exit', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'echo unexpected > "$d/write-ran"');
      const noProofLockf = fake(s, 'exit 0', 'no-proof-lockf');
      const writes = [
        keychainRequestFromArgv('security', client, ['add-generic-password', '-a', 'a', '-s', 'svc-add', '-X', '6869'], { timeoutMs: 2_000, lockfPath: noProofLockf }),
        keychainRequestFromArgv('security', client, ['delete-generic-password', '-a', 'a', '-s', 'svc-delete'], { timeoutMs: 2_000, lockfPath: noProofLockf }),
        keychainRequestFromArgv('helper', client, ['delete', 'svc-helper-delete', 'a'], { timeoutMs: 2_000, lockfPath: noProofLockf }),
      ];
      for (const write of writes) {
        assert.throws(() => runKeychainClientSync(write), (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'EQLBKEYCHAINWRAPPERNOPROOF');
          assert.equal((err as { writeOutcome?: unknown }).writeOutcome, 'unknown');
          return true;
        });
      }
      assert.equal(existsSync(join(s.dir, 'write-ran')), false);
    });
  });

  it('classifies EPIPE from an exited wrapper without reporting a write success', () => {
    const payload = 'ab'.repeat(8);
    const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

    assert.throws(() => keychainWrapperOutcome('svc-no-sentinel', { error: epipe(), status: 0, signal: null, stderr: '' }, true), (err: unknown) => {
      const error = err as Error & { code?: unknown; writeOutcome?: unknown };
      assert.equal(error.code, 'EQLBKEYCHAINWRAPPERNOPROOF');
      assert.equal(error.writeOutcome, 'unknown');
      assert.doesNotMatch(error.message, new RegExp(payload));
      return true;
    });
    assert.throws(() => keychainWrapperOutcome('svc-started', { error: epipe(), status: 0, signal: null, fd3: Buffer.from('qlb-keychain-client-started\n'), stderr: '' }, true), (err: unknown) => {
      const error = err as Error & { code?: unknown; writeOutcome?: unknown };
      assert.equal(error.code, 'EQLBKEYCHAINWRAPPERNOPROOF');
      assert.equal(error.writeOutcome, 'unknown');
      return true;
    });
    assert.throws(() => keychainWrapperOutcome('svc-waiting', { error: epipe(), status: 75, signal: null, stderr: '' }, true), KeychainRequestStillWaiting);

    const noStatus = epipe();
    assert.throws(() => keychainWrapperOutcome('svc-no-status', { error: noStatus, status: null, signal: null, stderr: '' }, true), (err: unknown) => {
      assert.strictEqual(err, noStatus);
      assert.equal((err as { writeOutcome?: unknown }).writeOutcome, 'unknown');
      return true;
    });
    const nonEpipe = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    assert.throws(() => keychainWrapperOutcome('svc-enoent', { error: nonEpipe, status: 0, signal: null, stderr: '' }, true), (err: unknown) => {
      assert.strictEqual(err, nonEpipe);
      assert.equal((err as { writeOutcome?: unknown }).writeOutcome, 'unknown');
      return true;
    });
  });

  it('turns a large write whose lockf exits before reading stdin into no-proof', () => {
    const s = state();
    withState(s, () => {
      const client = fake(s, 'echo unexpected > "$d/epipe-client-ran"');
      const exitingLockf = fake(s, 'exit 0', 'exiting-lockf');
      const secretHex = 'ab'.repeat(100_000);
      const write = keychainRequestFromArgv('security', client, ['add-generic-password', '-a', 'a', '-s', 'svc-epipe', '-X', secretHex], { timeoutMs: 2_000, lockfPath: exitingLockf });
      assert.throws(() => runKeychainClientSync(write), (err: unknown) => {
        const error = err as Error & { code?: unknown; writeOutcome?: unknown };
        assert.equal(error.code, 'EQLBKEYCHAINWRAPPERNOPROOF');
        assert.equal(error.writeOutcome, 'unknown');
        assert.notEqual(error.code, 'EPIPE');
        return true;
      });
      assert.equal(existsSync(join(s.dir, 'epipe-client-ran')), false);
    });
  });

  it('labels signalled, spawn-error, and no-proof write outcomes unknown but never labels reads', () => {
    const started = Buffer.from('qlb-keychain-client-started\n');
    const outcomes = [
      { error: new Error('spawn failed after start'), status: null, signal: null, fd3: started, stderr: '' },
      { status: null, signal: 'SIGKILL' as NodeJS.Signals, fd3: started, stderr: '' },
      { status: null, signal: null, fd3: undefined, stderr: '' },
    ];
    for (const outcome of outcomes) {
      assert.throws(() => keychainWrapperOutcome('svc-read', outcome, false), (err: unknown) => {
        assert.equal((err as { writeOutcome?: unknown }).writeOutcome, undefined);
        return true;
      });
      assert.throws(() => keychainWrapperOutcome('svc-write', outcome, true), (err: unknown) => {
        assert.equal((err as { writeOutcome?: unknown }).writeOutcome, 'unknown');
        return true;
      });
    }
  });
});

describe('S4a async pass-through lock shape', () => {
  it('(a,e) passes helper stdin through mode p without exposing it in wrapper argv', async () => {
    const s = state();
    await withState(s, async () => {
      const marker = `pass-through-${'left'}-${'right'}`;
      const client = fake(s, `ps -o args= -p "$PPID" > "$d/inner-args"
outer=$(ps -o ppid= -p "$PPID" | tr -d " ")
ps -o args= -p "$outer" > "$d/outer-args"
cat > "$d/stdin-copy"`);
      const outcome = await spawnPassThrough(keychainLockForService('svc-p', { lockfPath: s.lockfPath }), client, ['set', '--if-sha256', 'd', 'svc-p', 'a'], `${marker.slice(0, 12)}${marker.slice(12)}`);
      assert.equal(keychainWrapperOutcome('svc-p', outcome, true), 0);
      assert.equal(readFileSync(join(s.dir, 'stdin-copy'), 'utf8'), marker);
      assert.doesNotMatch(readFileSync(join(s.dir, 'inner-args'), 'utf8'), new RegExp(marker));
      assert.doesNotMatch(readFileSync(join(s.dir, 'outer-args'), 'utf8'), new RegExp(marker));
    });
  });

  it('(b) rejects a second pass-through client while the first lock holder is alive', { timeout: 30_000 }, async () => {
    const s = state();
    await withState(s, async () => {
      const holder = fake(s, 'echo $$ > "$d/pass-pid"\ncat > "$d/first-input"\necho first >> "$d/first-runs"\nsleep 8', 'pass-holder');
      const second = fake(s, 'echo second >> "$d/second-runs"', 'pass-second');
      const first = spawnPassThrough(keychainLockForService('svc-p-b', { lockfPath: s.lockfPath }), holder, ['set', '--if-sha256', 'd', 'svc-p-b', 'a'], 'first');
      waitFor(join(s.dir, 'pass-pid'));
      const began = Date.now();
      const duplicate = await spawnPassThrough(keychainLockForService('svc-p-b', { lockfPath: s.lockfPath }), second, ['set', '--if-sha256', 'd', 'svc-p-b', 'a'], 'second');
      assert.ok(Date.now() - began < 2_000);
      assert.throws(() => keychainWrapperOutcome('svc-p-b', duplicate, true), KeychainRequestStillWaiting);
      assert.equal(existsSync(join(s.dir, 'second-runs')), false);
      assert.equal(keychainWrapperOutcome('svc-p-b', await first, true), 0);
    });
  });

  it('(c,d,f) classifies a busy large sync write before EPIPE, keeps helper writes async-only, and gates lockf overrides', { timeout: 30_000 }, () => {
    const s = state();
    withState(s, () => {
      const holder = fake(s, 'echo $$ > "$d/write-pid"\nsleep 8', 'busy-holder');
      const writer = fake(s, 'echo unexpected > "$d/busy-writer-ran"', 'busy-writer');
      try {
        const hold = request(s, holder, 'svc-w', 3_000);
        assert.throws(() => runKeychainClientSync(hold), (err: unknown) => (err as { code?: unknown }).code === 'ETIMEDOUT');
        waitFor(join(s.dir, 'write-pid'));
        const began = Date.now();
        const write = keychainRequestFromArgv('security', writer, ['add-generic-password', '-a', 'a', '-s', 'svc-w', '-X', 'ab'.repeat(100_000)], { timeoutMs: 2_000, lockfPath: s.lockfPath });
        assert.throws(() => runKeychainClientSync(write), (err: unknown) => {
          assert.ok(err instanceof KeychainRequestStillWaiting);
          assert.equal((err as { writeOutcome?: unknown }).writeOutcome, undefined);
          return true;
        });
        assert.ok(Date.now() - began < 2_000);
        assert.equal(existsSync(join(s.dir, 'busy-writer-ran')), false);
        assert.throws(() => runKeychainClientSync({ kind: 'helper', file: writer, args: ['set', 'svc-w', 'a'], item: { service: 'svc-w', account: 'a' }, timeoutMs: 100, encoding: 'utf8' }), (err: unknown) => err instanceof KeychainClientNotStarted && /helper writes require the async runner/.test((err as Error).message));
        assert.throws(() => keychainLockForService('s', { lockfPath: '/usr/local/bin/lockf' }), (err: unknown) => (err as { code?: unknown }).code === 'EQLBKEYCHAINNOTSTARTED');
        waitForFree(s, 'svc-w', 20_000);
      } finally {
        // The fake has its own bounded lifetime; this only avoids retaining it if an assertion fails.
        killOwn(join(s.dir, 'write-pid'));
      }
    });
  });

  it('(5) converts a regular-file or broken-symlink lock directory to not-started', () => {
    for (const kind of ['file', 'broken-link'] as const) {
      const s = state();
      withState(s, () => {
        mkdirSync(join(s.home, '.qlb'), { mode: 0o700 });
        const directory = join(s.home, '.qlb', 'keychain-locks');
        if (kind === 'file') writeFileSync(directory, 'not a directory');
        else symlinkSync(join(s.dir, 'missing-lock-directory'), directory);
        assert.throws(() => keychainLockForService('svc-dir', { lockfPath: s.lockfPath }), (err: unknown) => {
          assert.equal((err as Error).message, 'Keychain request for svc-dir was not started: lock directory is not private');
          return true;
        });
      });
    }
  });

  it('(5) reports a non-privacy fs fault (~/.qlb is a file) as not writable, not as not private', () => {
    const s = state();
    withState(s, () => {
      writeFileSync(join(s.home, '.qlb'), 'not a directory');
      for (const attempt of [
        () => keychainLockForService('svc-ro', { lockfPath: s.lockfPath }),
        () => runKeychainClientSync(keychainRequestFromArgv('security', fake(s, 'echo run >> "$d/ro-runs"'), ['find-generic-password', '-s', 'svc-ro', '-w'], { timeoutMs: 2_000, lockfPath: s.lockfPath })),
      ]) {
        assert.throws(attempt, (err: unknown) => {
          assert.equal((err as Error).message, 'Keychain request for svc-ro was not started: lock directory is not writable');
          return true;
        });
      }
      assert.equal(existsSync(join(s.dir, 'ro-runs')), false);
    });
  });

  it('(5) converts a symlinked lock file to not-started through keychainLockForService', () => {
    const s = state();
    withState(s, () => {
      const directory = join(s.home, '.qlb', 'keychain-locks');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      symlinkSync('/dev/null', lockPath(s.home, 'svc-link-file'));
      assert.throws(() => keychainLockForService('svc-link-file', { lockfPath: s.lockfPath }), (err: unknown) => {
        assert.equal((err as Error).message, 'Keychain request for svc-link-file was not started: lock file could not be opened');
        return true;
      });
    });
  });
});
