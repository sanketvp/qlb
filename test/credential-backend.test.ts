import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import childProcess = require('node:child_process');
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, it, mock, type TestContext } from 'node:test';

import {
  isCredentialNotFound,
  isSecurityTimeout,
  keychainClientExecFileSync,
  macosKeychainExec,
  wrapCredentialError,
} from '../src/credential-backends';
import {
  DPAPI_DECRYPT_SCRIPT,
  DPAPI_ENCRYPT_SCRIPT,
  LinuxEncryptedFileBackend,
  LinuxLibsecretBackend,
  MacosKeychainBackend,
  WINDOWS_POWERSHELL_BASE_ARGS,
  WINDOWS_POWERSHELL_EXE,
  WindowsDpapiBackend,
  createRawCredentialBackend,
  defaultCredentialBackendHost,
  linuxSecretToolClearArgs,
  linuxSecretToolLookupArgs,
  linuxSecretToolStoreArgs,
  markFakeExecutor,
  selectBackendKind,
  type ExecFileSyncFn,
} from '../src/keychain';
import {
  KeychainClientDisabledInTests,
  KeychainRequestStillWaiting,
  isKeychainStillWaiting,
  keychainRequestFromArgv,
  runKeychainClientSync,
} from '../src/keychain-client';
import { waitForOwnPid } from '../test-support/own-pid';
import { portableLockf } from '../test-support/portable-lockf';

const deadPid = () => childProcess.spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;

describe('isCredentialNotFound', () => {
  it('accepts only definitive absent-item errors, including wrapped causes', () => {
    assert.equal(isCredentialNotFound({ status: 44 }), true);
    assert.equal(isCredentialNotFound(new Error('The specified item could not be found in the keychain.')), true);
    assert.equal(isCredentialNotFound(new Error('keychain delete failed: item not found')), true);
    assert.equal(
      isCredentialNotFound(Object.assign(new Error('credential operation failed'), {
        cause: new Error('The specified item could not be found in the keychain.'),
      })),
      true,
    );
  });

  it('rejects missing keychains, access failures, other statuses, and non-errors', () => {
    assert.equal(isCredentialNotFound(new Error('The specified keychain could not be found.')), false);
    assert.equal(isCredentialNotFound(new Error('User interaction is not allowed.')), false);
    assert.equal(isCredentialNotFound({ status: 51 }), false);
    assert.equal(isCredentialNotFound({ status: 36 }), false);
    assert.equal(isCredentialNotFound(null), false);
    assert.equal(isCredentialNotFound('item not found'), false);
  });
});

function withNoKillState<T>(fn: (state: { home: string; dir: string; lockfPath: string }) => T): T {
  const state = {
    home: mkdtempSync(join(tmpdir(), 'qlb-nokill-home-')),
    dir: mkdtempSync(join(tmpdir(), 'qlb-nokill-fake-')),
    lockfPath: '',
  };
  state.lockfPath = portableLockf(state.dir);
  const before = { QLB_TEST_MODE: process.env.QLB_TEST_MODE, QLB_HOME: process.env.QLB_HOME, HOME: process.env.HOME };
  Object.assign(process.env, { QLB_TEST_MODE: '1', QLB_HOME: state.home, HOME: state.home });
  try { return fn(state); } finally {
    for (const [key, value] of Object.entries(before)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
}

function noKillFake(dir: string, body: string, name = 'security-fake'): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nset -eu\nd=$(dirname "$0")\n${body}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function waitForOwnExit(path: string, timeoutMs = 20_000): void {
  const pid = waitForOwnPid(path);
  if (pid === undefined) return;
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try { process.kill(pid, 0); } catch { return; }
    childProcess.spawnSync('/bin/sh', ['-c', 'sleep 0.05'], {
      env: { ...process.env, QLB_TEST_MODE: '1', QLB_HOME: process.env.QLB_HOME!, HOME: process.env.HOME! },
    });
  }
  assert.fail('own fake did not exit in time');
}

function stopOwnFake(pidPath: string): void {
  const pid = waitForOwnPid(pidPath);
  if (pid === undefined) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* own fake already exited */ }
}

function noKillExecutor(fake: string, lockfPath: string): ExecFileSyncFn {
  return markFakeExecutor((_file, args, options) => String(runKeychainClientSync({
    ...keychainRequestFromArgv(options!.keychainKind!, fake, args, {
      timeoutMs: options!.timeout as number,
      lockfPath,
    }),
    lockfPath,
  })));
}

describe('CredentialBackend dispatch', () => {
  it('selects macos-keychain on darwin regardless of secret-tool', () => {
    assert.equal(
      selectBackendKind({ platform: 'darwin', commandExists: () => true }),
      'macos-keychain',
    );
    assert.equal(
      selectBackendKind({ platform: 'darwin', commandExists: () => false }),
      'macos-keychain',
    );
    const backend = createRawCredentialBackend({
      platform: 'darwin',
      homedir: () => '/tmp',
      execFileSync: markFakeExecutor(() => ''),
      commandExists: () => true,
    }, { env: {} });
    assert.equal(backend.kind, 'macos-keychain');
    assert.ok(backend instanceof MacosKeychainBackend);
  });

  it('selects linux-libsecret when secret-tool exists', () => {
    assert.equal(
      selectBackendKind({
        platform: 'linux',
        commandExists: (name) => name === 'secret-tool',
      }),
      'linux-libsecret',
    );
    const backend = createRawCredentialBackend({
      platform: 'linux',
      homedir: () => '/tmp',
      execFileSync: () => '',
      commandExists: (name) => name === 'secret-tool',
    }, { env: {} });
    assert.equal(backend.kind, 'linux-libsecret');
    assert.ok(backend instanceof LinuxLibsecretBackend);
  });

  it('falls back to linux-file when secret-tool is missing', () => {
    assert.equal(
      selectBackendKind({ platform: 'linux', commandExists: () => false }),
      'linux-file',
    );
    const dir = mkdtempSync(join(tmpdir(), 'qlb-dispatch-linux-'));
    const backend = createRawCredentialBackend({
      platform: 'linux',
      homedir: () => dir,
      execFileSync: () => {
        throw new Error('exec should not run for the file backend');
      },
      commandExists: () => false,
    }, { env: {} });
    assert.equal(backend.kind, 'linux-file');
    assert.ok(backend instanceof LinuxEncryptedFileBackend);
  });

  it('selects windows-dpapi on win32', () => {
    assert.equal(
      selectBackendKind({ platform: 'win32', commandExists: () => false }),
      'windows-dpapi',
    );
    const dir = mkdtempSync(join(tmpdir(), 'qlb-dispatch-win-'));
    const backend = createRawCredentialBackend({
      platform: 'win32',
      homedir: () => dir,
      execFileSync: () => '',
      commandExists: () => false,
    }, { env: {} });
    assert.equal(backend.kind, 'windows-dpapi');
    assert.ok(backend instanceof WindowsDpapiBackend);
  });

  it('uses the no-kill adapter for production macOS and retains marked test executors', () => {
    const host = defaultCredentialBackendHost();
    assert.equal(macosKeychainExec(host), keychainClientExecFileSync);
    const marked = markFakeExecutor(() => '');
    assert.equal(macosKeychainExec({ ...host, execFileSync: marked }), marked);
  });

  it('refuses an adapter call without a Keychain kind before spawning', () => {
    const spawnMock = mock.method(childProcess, 'spawnSync');
    try {
      assert.throws(
        () => keychainClientExecFileSync('/usr/bin/security', ['find-generic-password', '-s', 'x', '-w'], { timeout: 1_000 }),
        (err: unknown) => (err as { code?: unknown }).code === 'EQLBKEYCHAINNOTSTARTED',
      );
      assert.equal(spawnMock.mock.callCount(), 0);
    } finally {
      spawnMock.mock.restore();
    }
  });
});

describe('MacosKeychainBackend no-kill wiring', () => {
  it('preserves waiting, timeout and unknown-write outcomes through the runner', { timeout: 30_000 }, () => {
    withNoKillState((state) => {
      const get = noKillFake(state.dir, 'echo $$ > "$d/get.pid"\nsleep 15', 'get-fake');
      const backend = new MacosKeychainBackend({ execFileSync: noKillExecutor(get, state.lockfPath) });
      const started = Date.now();
      try {
        assert.throws(() => backend.getSync('svc-d', 'a1'), (err: unknown) => {
          const error = err as Error & { code?: unknown };
          assert.equal(error.message, 'keychain get failed for service=svc-d account=a1: security find-generic-password timed out after 5s');
          assert.equal(error.code, 'ETIMEDOUT');
          return true;
        });
        assert.ok(Date.now() - started >= 4_500);
        const waitingStarted = Date.now();
        assert.throws(() => backend.getSync('svc-d', 'a2'), (err: unknown) => {
          const error = err as Error & { reason?: unknown };
          assert.match(error.message, /is still waiting for an answer/);
          assert.equal(isSecurityTimeout(error), true);
          assert.equal(isKeychainStillWaiting(error), true);
          assert.equal(error.reason, 'still-waiting');
          return true;
        });
        assert.ok(Date.now() - waitingStarted < 2_000);
        assert.throws(() => backend.setSync('svc-d', 'a3', '{}'), (err: unknown) => {
          assert.equal((err as { writeOutcome?: unknown }).writeOutcome, 'not-started');
          assert.match((err as Error).message, /is still waiting for an answer/);
          return true;
        });
      } finally {
        stopOwnFake(join(state.dir, 'get.pid'));
        waitForOwnExit(join(state.dir, 'get.pid'));
      }

      const set = noKillFake(state.dir, 'echo $$ > "$d/set.pid"\nsleep 15', 'set-fake');
      const timedSet = new MacosKeychainBackend({ execFileSync: noKillExecutor(set, state.lockfPath) });
      try {
        assert.throws(() => timedSet.setSync('svc-set', 'a', '{}'), (err: unknown) => {
          const error = err as Error & { code?: unknown; writeOutcome?: unknown };
          assert.equal(error.message, 'security add-generic-password timed out after 5s');
          assert.equal(error.code, 'ETIMEDOUT');
          assert.equal(error.writeOutcome, 'unknown');
          return true;
        });
      } finally {
        stopOwnFake(join(state.dir, 'set.pid'));
        waitForOwnExit(join(state.dir, 'set.pid'));
      }

      const del = noKillFake(state.dir, 'echo $$ > "$d/delete.pid"\nsleep 15', 'delete-fake');
      const timedDelete = new MacosKeychainBackend({ execFileSync: noKillExecutor(del, state.lockfPath) });
      try {
        assert.throws(() => timedDelete.deleteSync('svc-delete', 'a'), (err: unknown) => {
          const error = err as Error & { code?: unknown; writeOutcome?: unknown };
          assert.match(error.message, /^keychain delete failed for service=svc-delete account=a:/);
          assert.equal(error.code, 'ETIMEDOUT');
          assert.equal(error.writeOutcome, 'unknown');
          return true;
        });
      } finally {
        stopOwnFake(join(state.dir, 'delete.pid'));
        waitForOwnExit(join(state.dir, 'delete.pid'));
      }
    });
  });

  it('turns a no-proof write into a content-free unknown outcome', () => {
    withNoKillState((state) => {
      const fake = noKillFake(state.dir, 'exit 0');
      const noProofLockf = noKillFake(state.dir, 'exit 0', 'no-proof-lockf');
      const backend = new MacosKeychainBackend({ execFileSync: noKillExecutor(fake, noProofLockf) });
      assert.throws(() => backend.setSync('svc-i', 'a', '{}'), (err: unknown) => {
        const error = err as Error & { code?: unknown; writeOutcome?: unknown };
        assert.equal(error.message, 'keychain set failed for service=svc-i account=a');
        assert.equal(error.code, 'EQLBKEYCHAINWRAPPERNOPROOF');
        assert.equal(error.writeOutcome, 'unknown');
        return true;
      });
    });
  });

  it('keeps a set payload out of wrapper argv while delivering it to the security client', () => {
    withNoKillState((state) => {
      const fake = noKillFake(state.dir, `printf '%s\\n' "$@" > "$d/set-argv"
ps -o args= -p "$PPID" > "$d/set-parent-args"
outer=$(ps -o ppid= -p "$PPID" | tr -d ' ')
ps -o args= -p "$outer" > "$d/set-grandparent-args"`, 'set-argv-fake');
      const backend = new MacosKeychainBackend({ execFileSync: noKillExecutor(fake, state.lockfPath) });
      const value = '{}';
      const valueHex = Buffer.from(value, 'utf8').toString('hex');
      backend.setSync('svc-argv', 'acct', value);
      const argv = readFileSync(join(state.dir, 'set-argv'), 'utf8').trim().split('\n');
      assert.deepEqual(argv.slice(-2), ['-X', valueHex]);
      assert.doesNotMatch(readFileSync(join(state.dir, 'set-parent-args'), 'utf8'), new RegExp(valueHex));
      assert.doesNotMatch(readFileSync(join(state.dir, 'set-grandparent-args'), 'utf8'), new RegExp(valueHex));
    });
  });

  it('treats disabled clients as pre-spawn and does not dereference non-object executor errors', () => {
    withNoKillState(() => {
      const disabled = new MacosKeychainBackend({
        execFileSync: markFakeExecutor(() => { throw new KeychainClientDisabledInTests(); }),
      });
      assert.throws(() => disabled.setSync('svc-disabled', 'a', '{}'), (err: unknown) => {
        assert.ok(err instanceof KeychainClientDisabledInTests);
        assert.equal((err as { writeOutcome?: unknown }).writeOutcome, 'not-started');
        return true;
      });

      let calls = 0;
      const nullOnUpdate = new MacosKeychainBackend({
        execFileSync: markFakeExecutor(() => {
          calls += 1;
          throw calls === 1 ? { status: 45 } : null;
        }),
      });
      assert.throws(
        () => nullOnUpdate.setSync('svc-null', 'a', '{}'),
        (err: unknown) => err instanceof Error && err.message === 'keychain set failed for service=svc-null account=a',
      );
    });
  });

  it('wrapCredentialError retains reason and write outcome', () => {
    const wrapped = wrapCredentialError('delete', 'svc', 'a', Object.assign(
      new KeychainRequestStillWaiting('svc'), { writeOutcome: 'not-started' },
    ));
    assert.equal((wrapped as { reason?: unknown }).reason, 'still-waiting');
    assert.equal((wrapped as { writeOutcome?: unknown }).writeOutcome, 'not-started');
  });
});

describe('Linux encrypted-file backend', () => {
  it('encrypts, writes 0600, round-trips, and overwrites', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-linux-file-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const service = 'qlb-test-linux-file';
    const account = 'acct';
    const blob = JSON.stringify({
      access: 'UNIQUE_PLAINTEXT_TOKEN_XYZ',
      refresh: 'UNIQUE_REFRESH_TOKEN_XYZ',
      expires: 1,
    });

    await backend.set(service, account, blob);
    assert.equal(await backend.get(service, account), blob);
    assert.equal(statSync(backend.filePath).mode & 0o777, 0o600);
    assert.equal(statSync(backend.keyPath).mode & 0o777, 0o600);

    const onDisk = readFileSync(backend.filePath, 'utf8');
    assert.equal(
      onDisk.includes('UNIQUE_PLAINTEXT_TOKEN_XYZ'),
      false,
      'plaintext must not appear in the store file',
    );

    backend.setSync(service, account, 'two');
    assert.equal(backend.getSync(service, account), 'two');

    backend.deleteSync(service, account);
    assert.throws(() => backend.getSync(service, account), /item not found/);
  });

  const failDirectoryFsync = (t: TestContext, kind: 'file' | 'directory') => {
    const fs = require('node:fs') as typeof import('node:fs');
    const { fsyncSync, fstatSync } = fs;
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fstatSync(fd).isDirectory() === (kind === 'directory')) throw Object.assign(new Error(`fixture ${kind} fsync failure`), { code: 'EINVAL' });
      return fsyncSync(fd);
    });
  };

  it('a credential write fails when its file cannot be synced (SAN-238)', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-linux-durable-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync('qlb-test-durable', 'acct', 'first');
    failDirectoryFsync(t, 'file');
    assert.throws(() => backend.setSync('qlb-test-durable', 'acct', 'second'));
  });

  it('a credential written where its directory cannot be synced is kept and warns', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-linux-durable-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync('qlb-test-durable', 'acct', 'first');
    failDirectoryFsync(t, 'directory');
    const warnings = t.mock.method(console, 'warn', () => {});
    backend.setSync('qlb-test-durable', 'acct', 'rotated-successor');
    assert.equal(backend.getSync('qlb-test-durable', 'acct'), 'rotated-successor');
    assert.ok(warnings.mock.callCount() >= 1);
  });

  it('the first credential written into a new store is kept when no directory can be synced, and warns', (t) => {
    const parent = mkdtempSync(join(tmpdir(), 'qlb-linux-parent-'));
    const backend = new LinuxEncryptedFileBackend({ dir: join(parent, 'credentials') });
    failDirectoryFsync(t, 'directory');
    const warnings = t.mock.method(console, 'warn', () => {});
    backend.setSync('qlb-test-first', 'acct', 'first-credential');
    assert.equal(backend.getSync('qlb-test-first', 'acct'), 'first-credential');
    assert.ok(warnings.mock.callCount() >= 1);
  });

  it('creating the store directory syncs the directory that holds it', (t) => {
    const parent = mkdtempSync(join(tmpdir(), 'qlb-linux-parent-'));
    const backend = new LinuxEncryptedFileBackend({ dir: join(parent, 'credentials') });
    const fs = require('node:fs') as typeof import('node:fs');
    const { fsyncSync, fstatSync } = fs;
    const parentInode = statSync(parent).ino;
    let parentSyncs = 0;
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fstatSync(fd).ino === parentInode) parentSyncs += 1;
      return fsyncSync(fd);
    });
    backend.setSync('qlb-test-parent', 'acct', 'first');
    assert.ok(parentSyncs >= 1);
  });

  it('a store whose parent directory cannot be listed still takes a refreshed credential, as main did', () => {
    const parent = mkdtempSync(join(tmpdir(), 'qlb-linux-parent-'));
    const backend = new LinuxEncryptedFileBackend({ dir: join(parent, 'credentials') });
    backend.setSync('qlb-test-parent', 'acct', 'old-token');
    chmodSync(parent, 0o311);
    try {
      backend.setSync('qlb-test-parent', 'acct', 'rotated-successor');
      assert.equal(backend.getSync('qlb-test-parent', 'acct'), 'rotated-successor');
    } finally {
      chmodSync(parent, 0o700);
    }
  });

  it('every chmod the store refuses is named in a warning, and the credential is kept', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-linux-chmod-named-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync('qlb-test-chmod', 'acct', 'first');
    chmodSync(dir, 0o755);
    const leftover = join(dir, `.credkey.lock.${deadPid()}.${'0'.repeat(16)}`);
    mkdirSync(leftover);
    writeFileSync(join(leftover, basename(leftover).slice('.credkey.lock.'.length)), '');
    const fs = require('node:fs') as typeof import('node:fs');
    t.mock.method(fs, 'chmodSync', () => { throw Object.assign(new Error('fixture chmod refusal'), { code: 'EPERM' }); });
    const warnings = t.mock.method(console, 'warn', () => {});
    const refused = () => warnings.mock.calls.map((call) => /refused chmod on (\S+) \(EPERM\)/.exec(String(call.arguments[0]))?.[1]);

    assert.equal(backend.getSync('qlb-test-chmod', 'acct'), 'first');
    assert.ok(refused().includes(dir), 'store directory');
    assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes(`chmod on ${dir} (EPERM); it stays at mode 755`)), 'store directory mode');

    backend.setSync('qlb-test-chmod', 'acct', 'second');
    assert.equal(backend.getSync('qlb-test-chmod', 'acct'), 'second');
    const named = refused();
    assert.ok(named.some((path) => path !== undefined && /\.credkey\.lock\.\d+\.[a-f0-9]{16}$/.test(path) && path !== leftover), 'staged lock directory');
    assert.ok(named.some((path) => path !== undefined && /\.credkey\.lock\.(\d+\.[a-f0-9]{16})\/\1/.test(path)), 'lock owner file');
    assert.ok(named.includes(leftover), 'dead leftover being removed');
  });

  it('a dead lock leftover that cannot be removed after a refused chmod is named in a warning, and the save still lands', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-linux-chmod-leftover-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync('qlb-test-chmod', 'acct', 'first');
    const leftover = join(dir, `.credkey.lock.${deadPid()}.${'0'.repeat(16)}`);
    mkdirSync(leftover);
    writeFileSync(join(leftover, basename(leftover).slice('.credkey.lock.'.length)), '');
    chmodSync(leftover, 0o500);
    const fs = require('node:fs') as typeof import('node:fs');
    t.mock.method(fs, 'chmodSync', () => { throw Object.assign(new Error('fixture chmod refusal'), { code: 'EPERM' }); });
    const warnings = t.mock.method(console, 'warn', () => {});
    try {
      backend.setSync('qlb-test-chmod', 'acct', 'second');
      assert.equal(backend.getSync('qlb-test-chmod', 'acct'), 'second');
      assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes(`could not remove ${leftover} `)));
    } finally {
      t.mock.restoreAll();
      chmodSync(leftover, 0o700);
    }
  });

  it('a store created where chmod is refused under umask 0 gives no group or other access', (t) => {
    const parent = mkdtempSync(join(tmpdir(), 'qlb-linux-chmod-umask-'));
    const backend = new LinuxEncryptedFileBackend({ dir: join(parent, 'credentials') });
    const fs = require('node:fs') as typeof import('node:fs');
    const refuse = () => { throw Object.assign(new Error('fixture chmod refusal'), { code: 'EPERM' }); };
    t.mock.method(fs, 'fchmodSync', refuse);
    t.mock.method(fs, 'chmodSync', refuse);
    t.mock.method(console, 'warn', () => {});
    const previous = process.umask(0);
    try {
      backend.setSync('qlb-test-chmod', 'acct', 'credential');
    } finally {
      process.umask(previous);
    }
    for (const path of [join(parent, 'credentials'), backend.keyPath, backend.filePath]) {
      assert.equal(statSync(path).mode & 0o077, 0, path);
    }
    assert.equal(backend.getSync('qlb-test-chmod', 'acct'), 'credential');
  });

  it('a filesystem that refuses chmod keeps the credential and warns, as main did', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-linux-chmod-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const fs = require('node:fs') as typeof import('node:fs');
    const refuse = () => { throw Object.assign(new Error('fixture chmod refusal'), { code: 'EPERM' }); };
    t.mock.method(fs, 'fchmodSync', refuse);
    t.mock.method(fs, 'chmodSync', refuse);
    const warnings = t.mock.method(console, 'warn', () => {});
    backend.setSync('qlb-test-chmod', 'acct', 'refreshed-successor');
    assert.equal(backend.getSync('qlb-test-chmod', 'acct'), 'refreshed-successor');
    assert.ok(warnings.mock.callCount() >= 1);
  });

  it('fails closed on a wrong key and on a tampered ciphertext', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-linux-tamper-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const service = 'qlb-test-tamper';
    const account = 'acct';
    backend.setSync(service, account, 'hello-secret');

    writeFileSync(backend.keyPath, randomBytes(32));
    const wrongKey = new LinuxEncryptedFileBackend({ dir });
    assert.throws(
      () => wrongKey.getSync(service, account),
      /keychain get failed for service=qlb-test-tamper/,
    );

    const dir2 = mkdtempSync(join(tmpdir(), 'qlb-linux-tamper2-'));
    const honest = new LinuxEncryptedFileBackend({ dir: dir2 });
    honest.setSync(service, account, 'hello-secret');
    const store = JSON.parse(readFileSync(honest.filePath, 'utf8')) as {
      items: Record<string, { iv: string; tag: string; data: string }>;
    };
    const itemKey = Object.keys(store.items)[0];
    const buf = Buffer.from(store.items[itemKey].data, 'base64');
    buf[0] ^= 0xff;
    store.items[itemKey].data = buf.toString('base64');
    writeFileSync(honest.filePath, JSON.stringify(store));
    assert.throws(
      () => honest.getSync(service, account),
      /keychain get failed for service=qlb-test-tamper/,
    );
  });
});

describe('Linux credential key creation (SAN-269)', () => {
  const SERVICE = 'qlb-test-credkey';
  const CHILD = join(process.cwd(), 'dist-test', 'test-support', 'credkey-child.js');
  const fs = require('node:fs') as typeof import('node:fs');

  const temps = (dir: string) => readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  const keyTemps = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('.qlb-.credkey.'));
  const keyLeftovers = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('.qlb-.credkey.') || name.startsWith('.credkey.lock.'));
  const runChild = (mode: string, dir: string, filePath: string, value: string, ...extra: string[]) =>
    childProcess.spawnSync(process.execPath, [CHILD, mode, dir, filePath, value, ...extra], { encoding: 'utf8' });
  const startChild = (t: TestContext, mode: string, dir: string, filePath: string, value: string, ...extra: string[]) => {
    const child = childProcess.spawn(process.execPath, [CHILD, mode, dir, filePath, value, ...extra], { stdio: ['ignore', 'ignore', 'pipe'] });
    t.after(() => { child.kill('SIGKILL'); });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      child.on('close', (code, signal) => resolveExit({ code, signal }));
    });
    return { child, done, stderr: () => stderr };
  };
  const failLinks = (t: TestContext) => {
    t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('fixture link ENOTSUP'), { code: 'ENOTSUP' }); });
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const trackKeySyncBeforeStore = (t: TestContext, backend: LinuxEncryptedFileBackend) => {
    const { fsyncSync, fstatSync, renameSync } = fs;
    const dirInode = statSync(dirname(backend.keyPath)).ino;
    const seen = { keyDirSynced: false, storePublishedAfterKeySync: false };
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      const stat = fstatSync(fd);
      if (stat.isDirectory() && stat.ino === dirInode && existsSync(backend.keyPath)) seen.keyDirSynced = true;
      return fsyncSync(fd);
    });
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      if (to === backend.filePath) seen.storePublishedAfterKeySync = seen.keyDirSynced;
      return renameSync(from, to);
    });
    return seen;
  };

  it('a second process that creates the key after the first saw none shares that key, so both credentials decrypt', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-race-'));
    const first = new LinuxEncryptedFileBackend({ dir });
    const second = new LinuxEncryptedFileBackend({ dir });
    const { readFileSync: realReadFileSync } = fs;
    let interleaved = false;
    t.mock.method(fs, 'readFileSync', ((path: string, ...rest: unknown[]) => {
      try {
        return (realReadFileSync as (...args: unknown[]) => unknown)(path, ...rest);
      } catch (err) {
        if (path === first.keyPath && !interleaved) {
          interleaved = true;
          second.setSync(SERVICE, 'second', 'second-credential');
        }
        throw err;
      }
    }) as typeof fs.readFileSync);

    assert.throws(() => first.getSync(SERVICE, 'first'), /item not found/);
    first.setSync(SERVICE, 'first', 'first-credential');

    assert.equal(interleaved, true);
    const reader = new LinuxEncryptedFileBackend({ dir });
    assert.equal(reader.getSync(SERVICE, 'first'), 'first-credential');
    assert.equal(reader.getSync(SERVICE, 'second'), 'second-credential');
    assert.deepEqual(temps(dir), []);
  });

  it('processes started together all end up with one key that decrypts every credential they wrote', async () => {
    for (let round = 0; round < 10; round += 1) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-procs-'));
      const barrier = join(dir, 'go');
      const children = Array.from({ length: 8 }, (_, index) => {
        const filePath = join(dir, `store-${index}.json`);
        const ready = join(dir, `ready-${index}`);
        const child = childProcess.spawn(
          process.execPath,
          [CHILD, 'race', dir, filePath, `credential-${index}`, ready, barrier],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        const done = new Promise<number | null>((resolveExit) => child.on('close', (code) => resolveExit(code)));
        return { filePath, ready, done, stderr: () => stderr };
      });
      while (!children.every((child) => existsSync(child.ready))) await new Promise((r) => setTimeout(r, 5));
      writeFileSync(barrier, '');
      for (const child of children) assert.equal(await child.done, 0, child.stderr());

      assert.equal(readFileSync(join(dir, '.credkey')).length, 32);
      children.forEach((child, index) => {
        const reader = new LinuxEncryptedFileBackend({ dir, filePath: child.filePath });
        assert.equal(reader.getSync(SERVICE, 'acct'), `credential-${index}`);
      });
      assert.deepEqual(temps(dir), []);
    }
  });

  it('a key that could not be synced is never published and no credential is saved', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-fsync-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const { fsyncSync, fstatSync } = fs;
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fstatSync(fd).isFile()) throw Object.assign(new Error('fixture file fsync failure'), { code: 'EIO' });
      return fsyncSync(fd);
    });

    assert.throws(() => backend.setSync(SERVICE, 'acct', 'credential'), /fixture file fsync failure/);
    assert.equal(existsSync(backend.keyPath), false);
    assert.equal(existsSync(backend.filePath), false);
    assert.deepEqual(temps(dir), []);
  });

  it('the key directory is synced with the key in it before the first credential is published', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-order-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const seen = trackKeySyncBeforeStore(t, backend);
    backend.setSync(SERVICE, 'acct', 'credential');
    assert.equal(seen.storePublishedAfterKeySync, true);
  });

  it('a crash at any step of the first save never blocks the next save, keeps a published key, and leaves no key temp', (t) => {
    failLinks(t);
    let completed = false;
    for (let step = 1; step <= 300 && !completed; step += 1) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-crashat-'));
      const backend = new LinuxEncryptedFileBackend({ dir });
      const child = runChild('crash-at', dir, backend.filePath, 'first', String(step));
      completed = child.status === 0;
      if (!completed) assert.equal(child.signal, 'SIGKILL', `step ${step}: ${child.stderr}`);
      const published = existsSync(backend.keyPath) ? readFileSync(backend.keyPath) : null;

      backend.setSync(SERVICE, 'next', `after-step-${step}`);

      if (published?.length === 32) assert.deepEqual(readFileSync(backend.keyPath), published, `step ${step}`);
      const reader = new LinuxEncryptedFileBackend({ dir });
      assert.equal(reader.getSync(SERVICE, 'next'), `after-step-${step}`);
      if (completed) assert.equal(reader.getSync(SERVICE, 'acct'), 'first');
      assert.deepEqual(keyTemps(dir), [], `step ${step}`);
    }
    assert.equal(completed, true);
  });

  it('after a crash right after the key is published, the next start keeps that key and syncs its directory before use', (t) => {
    failLinks(t);
    for (let step = 1; step <= 300; step += 1) {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-published-'));
      const backend = new LinuxEncryptedFileBackend({ dir });
      const child = runChild('crash-at', dir, backend.filePath, 'never-written', String(step));
      assert.equal(child.signal, 'SIGKILL', `step ${step}: ${child.stderr}`);
      if (!existsSync(backend.keyPath)) continue;
      const crashedKey = readFileSync(backend.keyPath);
      assert.equal(crashedKey.length, 32);
      assert.equal(existsSync(backend.filePath), false);

      const seen = trackKeySyncBeforeStore(t, backend);
      backend.setSync(SERVICE, 'acct', 'after-restart');
      assert.equal(seen.storePublishedAfterKeySync, true);
      assert.deepEqual(readFileSync(backend.keyPath), crashedKey);
      assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'after-restart');
      return;
    }
    assert.fail('no crash point published the key');
  });

  it('a peer never saves a credential under key bytes whose sync later fails', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-gate-'));
    const gate = mkdtempSync(join(tmpdir(), 'qlb-credkey-gate-ctl-'));
    const keyPath = join(dir, '.credkey');
    const creator = startChild(t, 'sync-gate', dir, join(dir, 'creator.json'), 'creator', gate);
    let exited = false;
    void creator.done.then(() => { exited = true; });
    let peer: ReturnType<typeof startChild> | undefined;
    let unsynced: Buffer | undefined;
    for (let gateStep = 1; !exited; gateStep += 1) {
      while (!exited && !existsSync(join(gate, `ready-${gateStep}`))) await sleep(5);
      if (exited) break;
      const visible = existsSync(keyPath) && statSync(keyPath).size === 32;
      if (visible && !peer) {
        unsynced = readFileSync(keyPath);
        peer = startChild(t, 'plain', dir, join(dir, 'peer.json'), 'peer');
        await Promise.race([peer.done, sleep(1_000)]);
      }
      writeFileSync(join(gate, 'go.next'), visible ? 'fail' : 'pass');
      renameSync(join(gate, 'go.next'), join(gate, `go-${gateStep}`));
    }
    await creator.done;
    peer ??= startChild(t, 'plain', dir, join(dir, 'peer.json'), 'peer');
    assert.deepEqual(await peer.done, { code: 0, signal: null }, peer.stderr());

    const key = readFileSync(keyPath);
    assert.equal(key.length, 32);
    if (unsynced) assert.notDeepEqual(key, unsynced);
    assert.equal(new LinuxEncryptedFileBackend({ dir, filePath: join(dir, 'peer.json') }).getSync(SERVICE, 'acct'), 'peer');
    assert.deepEqual(keyLeftovers(dir), []);
  });

  it('a save waits while another process is creating the key, and takes over once that process is killed', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-held-'));
    const gate = mkdtempSync(join(tmpdir(), 'qlb-credkey-held-ctl-'));
    const creator = startChild(t, 'sync-gate', dir, join(dir, 'creator.json'), 'creator', gate);
    while (!existsSync(join(gate, 'ready-1'))) await sleep(5);

    const peer = startChild(t, 'plain', dir, join(dir, 'peer.json'), 'peer');
    const early = await Promise.race([peer.done, sleep(750).then(() => 'waiting' as const)]);
    assert.equal(early, 'waiting', peer.stderr());
    assert.equal(existsSync(join(dir, 'peer.json')), false);

    creator.child.kill('SIGKILL');
    assert.equal((await creator.done).signal, 'SIGKILL');
    assert.deepEqual(await peer.done, { code: 0, signal: null }, peer.stderr());
    assert.equal(new LinuxEncryptedFileBackend({ dir, filePath: join(dir, 'peer.json') }).getSync(SERVICE, 'acct'), 'peer');
    assert.equal(existsSync(join(dir, 'creator.json')), false);
    assert.deepEqual(keyLeftovers(dir), []);
  });

  it('creating the key removes key temps left by dead processes and keeps those of running ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-sweep-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const dead = `.qlb-.credkey.${deadPid()}.${'d'.repeat(16)}.tmp`;
    const live = `.qlb-.credkey.${process.pid}.${'a'.repeat(16)}.tmp`;
    writeFileSync(join(dir, dead), randomBytes(32), { mode: 0o600 });
    writeFileSync(join(dir, live), randomBytes(32), { mode: 0o600 });

    backend.setSync(SERVICE, 'acct', 'credential');

    assert.deepEqual(keyLeftovers(dir), [live]);
    assert.equal(backend.getSync(SERVICE, 'acct'), 'credential');
  });

  for (const [label, bytes] of [['truncated', randomBytes(16)], ['empty', Buffer.alloc(0)]] as const) {
    it(`an existing ${label} key beside saved credentials is a clear error and is never replaced`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-short-'));
      const backend = new LinuxEncryptedFileBackend({ dir });
      backend.setSync(SERVICE, 'saved', 'saved-credential');
      const store = readFileSync(backend.filePath);
      writeFileSync(backend.keyPath, bytes, { mode: 0o600 });

      assert.throws(() => backend.setSync(SERVICE, 'acct', 'credential'), /credential key file .*\.credkey is not 32 bytes/);
      assert.throws(() => backend.getSync(SERVICE, 'saved'), /credential key file .*\.credkey is not 32 bytes/);
      assert.deepEqual(readFileSync(backend.keyPath), bytes);
      assert.deepEqual(readFileSync(backend.filePath), store);
    });

    it(`an existing ${label} key with no saved credentials is replaced, and the credential saved under the new key decrypts`, (t) => {
      failLinks(t);
      const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-short-'));
      const backend = new LinuxEncryptedFileBackend({ dir });
      writeFileSync(backend.keyPath, bytes, { mode: 0o600 });

      backend.setSync(SERVICE, 'acct', 'credential');

      assert.equal(readFileSync(backend.keyPath).length, 32);
      assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
      assert.deepEqual(keyLeftovers(dir), []);
    });
  }

  it('an existing unreadable key is an error and is never replaced', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-unreadable-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const key = randomBytes(32);
    writeFileSync(backend.keyPath, key, { mode: 0o600 });
    chmodSync(backend.keyPath, 0o000);
    try {
      assert.throws(() => backend.setSync(SERVICE, 'acct', 'credential'), /EACCES/);
    } finally {
      chmodSync(backend.keyPath, 0o600);
    }
    assert.deepEqual(readFileSync(backend.keyPath), key);
    assert.equal(existsSync(backend.filePath), false);
  });

  it('a key created under a umask that removes owner read is still readable, so its credential decrypts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-umask-'));
    const previous = process.umask(0o477);
    try {
      new LinuxEncryptedFileBackend({ dir }).setSync(SERVICE, 'acct', 'credential');
    } finally {
      process.umask(previous);
    }
    const reader = new LinuxEncryptedFileBackend({ dir });
    assert.equal(statSync(reader.keyPath).mode & 0o777, 0o600);
    assert.equal(reader.getSync(SERVICE, 'acct'), 'credential');
  });

  it('reading a credential does not warn about an unsynced write when the directory cannot be synced', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-read-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync(SERVICE, 'acct', 'credential');
    const { fsyncSync, fstatSync } = fs;
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fstatSync(fd).isDirectory()) throw Object.assign(new Error('fixture directory fsync failure'), { code: 'EIO' });
      return fsyncSync(fd);
    });
    const warnings = t.mock.method(console, 'warn', () => {});

    assert.equal(backend.getSync(SERVICE, 'acct'), 'credential');
    assert.equal(warnings.mock.callCount(), 0);
  });

  const failDirectorySyncs = (t: TestContext, passing = 0) => {
    const { fsyncSync, fstatSync } = fs;
    const seen = { directorySyncs: 0 };
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fstatSync(fd).isDirectory()) {
        seen.directorySyncs += 1;
        if (seen.directorySyncs > passing) throw Object.assign(new Error('fixture directory fsync failure'), { code: 'EIO' });
      }
      return fsyncSync(fd);
    });
    return seen;
  };

  const KEY_UNSYNCED = /credential key .*\.credkey is on disk, but its directory could not be synced after 3 tries \(EIO\), so the key may not survive a crash; the credential was not saved\. Keep .*\.credkey: a retry reuses it, and any credential already saved needs it\. Retry once .* can be synced/;
  const keyUnsyncedError = (backend: LinuxEncryptedFileBackend): Error => {
    try {
      backend.setSync(SERVICE, 'acct', 'credential');
    } catch (err) {
      assert.ok(err instanceof Error);
      assert.match(err.message, KEY_UNSYNCED);
      assert.doesNotMatch(err.message, /nothing was saved/);
      const key = readFileSync(backend.keyPath);
      assert.equal(err.message.includes(key.toString('hex')), false);
      assert.equal(err.message.includes(key.toString('base64')), false);
      return err;
    }
    assert.fail('the save should be refused while the key directory cannot be synced');
  };

  it('a save is refused before any credential is written while the new key directory cannot be synced, and succeeds once it can', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-dirsync-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    failDirectorySyncs(t);
    t.mock.method(console, 'warn', () => {});

    keyUnsyncedError(backend);
    assert.equal(existsSync(backend.filePath), false);
    const key = readFileSync(backend.keyPath);
    assert.equal(key.length, 32);

    keyUnsyncedError(backend);
    assert.equal(existsSync(backend.filePath), false);
    assert.deepEqual(readFileSync(backend.keyPath), key, 'a retry reuses the key on disk');

    t.mock.restoreAll();
    backend.setSync(SERVICE, 'acct', 'credential');
    assert.deepEqual(readFileSync(backend.keyPath), key);
    assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
  });

  it('a key found on disk is not used for a save until its directory syncs, so saved credentials stay untouched', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-dirsync-peer-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync(SERVICE, 'saved', 'saved-credential');
    const store = readFileSync(backend.filePath);
    failDirectorySyncs(t);
    t.mock.method(console, 'warn', () => {});

    const key = readFileSync(backend.keyPath);
    keyUnsyncedError(backend);
    assert.deepEqual(readFileSync(backend.filePath), store);
    assert.deepEqual(readFileSync(backend.keyPath), key);
    assert.equal(backend.getSync(SERVICE, 'saved'), 'saved-credential');
  });

  it('a single failed key directory sync is retried and the save goes ahead', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-dirsync-retry-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync(SERVICE, 'saved', 'saved-credential');
    const { fsyncSync, fstatSync } = fs;
    let failed = false;
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fstatSync(fd).isDirectory() && !failed) {
        failed = true;
        throw Object.assign(new Error('fixture directory fsync failure'), { code: 'EIO' });
      }
      return fsyncSync(fd);
    });

    backend.setSync(SERVICE, 'acct', 'credential');
    assert.equal(failed, true);
    assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
  });

  it('a filesystem that cannot sync directories at all still saves', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-dirsync-unsupported-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    const { fsyncSync, fstatSync } = fs;
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      if (fstatSync(fd).isDirectory()) throw Object.assign(new Error('fixture directory fsync unsupported'), { code: 'EINVAL' });
      return fsyncSync(fd);
    });
    t.mock.method(console, 'warn', () => {});

    backend.setSync(SERVICE, 'acct', 'credential');
    assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'acct'), 'credential');
  });

  it('once the key directory has synced, a credential file whose directory cannot be synced is kept and warns', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-dirsync-store-'));
    const backend = new LinuxEncryptedFileBackend({ dir });
    backend.setSync(SERVICE, 'saved', 'saved-credential');
    const key = readFileSync(backend.keyPath);
    failDirectorySyncs(t, 1);
    const warnings = t.mock.method(console, 'warn', () => {});

    backend.setSync(SERVICE, 'acct', 'credential');
    assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes(dir)));
    assert.equal(backend.getSync(SERVICE, 'acct'), 'credential');
    assert.deepEqual(readFileSync(backend.keyPath), key);
  });

  it('a crash at any step of the first save under any umask never blocks the next save', (t) => {
    const stuck: string[] = [];
    for (const mask of [0o022, 0o077, 0o277, 0o477]) {
      let completed = false;
      let steps = 0;
      for (let step = 1; step <= 300 && !completed; step += 1) {
        steps = step;
        const dir = mkdtempSync(join(tmpdir(), 'qlb-credkey-umask-crash-'));
        const backend = new LinuxEncryptedFileBackend({ dir });
        const child = runChild('crash-at', dir, backend.filePath, 'first', String(step), mask.toString(8));
        completed = child.status === 0;
        if (!completed) assert.equal(child.signal, 'SIGKILL', `umask ${mask.toString(8)} step ${step}: ${child.stderr}`);
        const previous = process.umask(mask);
        try {
          backend.setSync(SERVICE, 'next', `after-step-${step}`);
          assert.equal(new LinuxEncryptedFileBackend({ dir }).getSync(SERVICE, 'next'), `after-step-${step}`);
        } catch (err) {
          stuck.push(`umask ${mask.toString(8)} step ${step}: ${(err as Error).message}`);
        } finally {
          process.umask(previous);
        }
      }
      assert.equal(completed, true, `umask ${mask.toString(8)}`);
      t.diagnostic(`umask ${mask.toString(8).padStart(4, '0')}: steps ${steps}, stuckSteps ${stuck.filter((line) => line.startsWith(`umask ${mask.toString(8)} `)).length}`);
    }
    assert.deepEqual(stuck, []);
  });
});

describe('Linux libsecret command construction', () => {
  it('store/lookup/clear use secret-tool argv and pass the secret on stdin', () => {
    const calls: Array<{ file: string; args: string[]; input?: string }> = [];
    const exec: ExecFileSyncFn = (file, args, opts) => {
      calls.push({
        file,
        args: [...args],
        input: typeof opts?.input === 'string' ? opts.input : undefined,
      });
      if (args[0] === 'lookup') return 'secret-value\n';
      return '';
    };
    const backend = new LinuxLibsecretBackend({ execFileSync: exec });
    const service = 'qlb:test:a';
    const account = 'acct';

    backend.setSync(service, account, '{"a":1}');
    assert.equal(calls[0]?.file, 'secret-tool');
    assert.deepEqual(calls[0]?.args, linuxSecretToolStoreArgs(service, account));
    assert.deepEqual(calls[0]?.args, [
      'store', '--label', service, 'service', service, 'account', account,
    ]);
    assert.equal(calls[0]?.input, '{"a":1}');
    assert.equal(calls[0]?.args.includes('{"a":1}'), false);

    assert.equal(backend.getSync(service, account), 'secret-value');
    assert.deepEqual(calls[1]?.args, linuxSecretToolLookupArgs(service, account));

    backend.deleteSync(service, account);
    assert.deepEqual(calls[2]?.args, linuxSecretToolClearArgs(service, account));
  });

  it('linux secret-tool lookups pass a timeout and a timeout is an operational error, not not-found', () => {
    const calls: Array<{ timeout?: number }> = [];
    const exec: ExecFileSyncFn = (_file, args, opts) => {
      calls.push({ timeout: opts?.timeout });
      return args[0] === 'lookup' ? 'stored-value\n' : '';
    };
    const backend = new LinuxLibsecretBackend({ execFileSync: exec });

    backend.setSync('qlb-test-linux-timeout', 'acct', '{"test":true}');
    assert.equal(backend.getSync('qlb-test-linux-timeout', 'acct'), 'stored-value');
    backend.deleteSync('qlb-test-linux-timeout', 'acct');
    assert.deepEqual(calls.map((call) => call.timeout), [5_000, 5_000, 5_000]);

    const timeout = Object.assign(new Error('secret-tool timed out'), {
      code: 'ETIMEDOUT',
      signal: 'SIGTERM',
    });
    const timedOutBackend = new LinuxLibsecretBackend({
      execFileSync: () => { throw timeout; },
    });
    let thrown: unknown;
    assert.throws(() => timedOutBackend.getSync('qlb-test-linux-timeout', 'acct'), (error: unknown) => {
      thrown = error;
      return error instanceof Error && /timed out/.test(error.message);
    });
    assert.equal(isCredentialNotFound(thrown), false);
    // qlb doctor classifies timeouts with isSecurityTimeout; the wrapped error must keep its code.
    assert.equal(isSecurityTimeout(thrown), true);
  });
});

describe('Windows DPAPI command construction', () => {
  it('encrypts via powershell stdin and never puts plaintext on argv', () => {
    const calls: Array<{ file: string; args: string[]; input?: string }> = [];
    const exec: ExecFileSyncFn = (file, args, opts) => {
      const input = typeof opts?.input === 'string' ? opts.input : undefined;
      calls.push({ file, args: [...args], input });
      const script = args[args.length - 1];
      if (script === DPAPI_ENCRYPT_SCRIPT) return '01000000DPAPIBLOB\n';
      if (script === DPAPI_DECRYPT_SCRIPT) return 'plain-secret';
      throw new Error(`unexpected script: ${String(script).slice(0, 40)}`);
    };
    const filePath = join(mkdtempSync(join(tmpdir(), 'qlb-win-dpapi-')), 'credentials-windows.json');
    const backend = new WindowsDpapiBackend({ filePath, execFileSync: exec });
    const service = 'qlb:test:a';
    const account = 'acct';
    const secret = 'plain-secret';

    backend.setSync(service, account, secret);
    assert.equal(calls[0]?.file, WINDOWS_POWERSHELL_EXE);
    assert.deepEqual(calls[0]?.args.slice(0, 5), [...WINDOWS_POWERSHELL_BASE_ARGS]);
    assert.equal(calls[0]?.args[5], DPAPI_ENCRYPT_SCRIPT);
    assert.equal(calls[0]?.input, secret);
    assert.equal(calls[0]?.args.some((a) => a.includes(secret)), false);

    const stored = JSON.parse(readFileSync(filePath, 'utf8')) as { items: Record<string, string> };
    assert.equal(Object.values(stored.items)[0], '01000000DPAPIBLOB');
    assert.equal(JSON.stringify(stored).includes(secret), false);

    assert.equal(backend.getSync(service, account), secret);
    assert.equal(calls[1]?.args[5], DPAPI_DECRYPT_SCRIPT);
    assert.equal(calls[1]?.input, '01000000DPAPIBLOB');
    assert.equal(calls[1]?.args.some((a) => a.includes(secret)), false);

    backend.deleteSync(service, account);
    assert.throws(() => backend.getSync(service, account), /item not found/);
  });
});
