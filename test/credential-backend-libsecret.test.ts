import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { codexSlotReadFailure } from '../src/codex-consume';
import {
  LINUX_SECRET_TOOL_TIMEOUT_MS,
  LinuxLibsecretBackend,
  isCredentialNotFound,
  isSecurityTimeout,
  type ExecFileSyncFn,
} from '../src/credential-backends';

delete process.env.SECRET_SERVICE_BUS_NAME;

const FAKE_SECRET_TOOL = `#!/bin/sh
[ "$1" = search ] && : > "$FAKE_STATE/searched"
case "$FAKE_SECRET_TOOL_MODE:$1" in
  present:lookup) printf 'secret-value\\n' ;;
  present:clear) ;;
  present:search|locked:search|locked-message:search)
    printf '[1]\\nlabel = qlb\\ncreated = 2026-12-04 00:00:00\\nmodified = 2026-12-04 00:00:00\\n'
    printf 'attribute.service = qlb\\n' >&2 ;;
  absent:search|lookup-message:search|silent-exit-2:search) ;;
  search-fails:search) printf 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY\\n' >&2; exit 1 ;;
  search-hangs:search|lookup-hangs:*) exec sleep 5 ;;
  search-garbage:search) printf 'unexpected\\n' ;;
  absent:*|locked:*|search-fails:*|search-hangs:*|search-garbage:*) exit 1 ;;
  no-dbus:*) printf 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY\\n' >&2; exit 1 ;;
  locked-message:*) printf 'secret-tool: Cannot get secret of a locked object\\n' >&2; exit 1 ;;
  lookup-message:*) printf 'secret-tool: Permission denied\\n' >&2; exit 1 ;;
  silent-exit-2:*) exit 2 ;;
  *) printf 'unexpected fake mode\\n' >&2; exit 99 ;;
esac
`;

const FAKE_GDBUS = `#!/bin/sh
[ "$1 $2 $3 $4 $5" = "call --session --dest org.freedesktop.secrets --object-path" ] || exit 98
[ "$7 $8" = "--method org.freedesktop.DBus.Properties.Get" ] || exit 98
mode=$FAKE_COLLECTIONS
if [ -e "$FAKE_STATE/searched" ]; then
  case "$mode" in unlocks-during-search|opens-during-search) mode=unlocked ;; esac
else
  case "$mode" in unlocks-during-search) mode=locked ;; opens-during-search) mode=login-only ;; esac
fi
case "$mode:\${10}:$6" in
  *:Collections:/org/freedesktop/secrets)
    case "$mode" in
      login-only) printf "(<[objectpath '/org/freedesktop/secrets/collection/login']>,)\\n" ;;
      none) printf '(<@ao []>,)\\n' ;;
      error) printf 'Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: not provided\\n' >&2; exit 1 ;;
      garbage) printf "(<'login'>,)\\n" ;;
      hangs) exec sleep 5 ;;
      *) printf "(<[objectpath '/org/freedesktop/secrets/collection/login', '/org/freedesktop/secrets/collection/session']>,)\\n" ;;
    esac ;;
  locked:Locked:/org/freedesktop/secrets/collection/login) printf '(<true>,)\\n' ;;
  lock-unreadable:Locked:/org/freedesktop/secrets/collection/login) printf "(<'unknown'>,)\\n" ;;
  *:Locked:/org/freedesktop/secrets/collection/*) printf '(<false>,)\\n' ;;
  *) exit 97 ;;
esac
`;

const FAKE_HANG_TIMEOUT_MS = 300;
const binDir = mkdtempSync(join(tmpdir(), 'qlb-fake-secret-tool-'));
for (const [name, script] of [['secret-tool', FAKE_SECRET_TOOL], ['gdbus', FAKE_GDBUS]] as const) {
  writeFileSync(join(binDir, name), script);
  chmodSync(join(binDir, name), 0o755);
}

function fakeSecretTool(mode: string, collections = 'unlocked'): { backend: LinuxLibsecretBackend; commands: string[] } {
  const commands: string[] = [];
  const stateDir = mkdtempSync(join(tmpdir(), 'qlb-fake-secret-tool-state-'));
  const exec: ExecFileSyncFn = (file, args, options) => {
    assert.equal(options?.timeout, LINUX_SECRET_TOOL_TIMEOUT_MS);
    commands.push(file === 'secret-tool' ? String(args[0]) : `${file}:${String(args[args.length - 1])}`);
    return execFileSync(file, [...args], {
      ...options,
      encoding: 'utf8',
      timeout: `${mode}:${collections}`.includes('hangs') ? FAKE_HANG_TIMEOUT_MS : options?.timeout,
      env: { PATH: `${binDir}:/usr/bin:/bin`, FAKE_SECRET_TOOL_MODE: mode, FAKE_COLLECTIONS: collections, FAKE_STATE: stateDir },
    });
  };
  return { backend: new LinuxLibsecretBackend({ execFileSync: exec }), commands };
}

const SERVICE = 'qlb:openai-codex:slot-a';
const ACCOUNT = 'qlb';

function thrownBy(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  assert.fail('expected the backend to throw');
}

const operations = [
  { name: 'get', command: 'lookup', run: (backend: LinuxLibsecretBackend) => backend.getSync(SERVICE, ACCOUNT) },
  { name: 'delete', command: 'clear', run: (backend: LinuxLibsecretBackend) => backend.deleteSync(SERVICE, ACCOUNT) },
] as const;

describe('Linux libsecret absent-item classification', { skip: process.platform === 'win32' }, () => {
  for (const operation of operations) {
    it(`${operation.name}: an absent item is not-found, proven by an empty search with every collection unlocked`, () => {
      const { backend, commands } = fakeSecretTool('absent');
      const error = thrownBy(() => operation.run(backend));
      assert.equal(isCredentialNotFound(error), true);
      assert.equal((error as Error).message,
        `keychain ${operation.name} failed for service=${SERVICE} account=${ACCOUNT}: item not found`);
      const locks = ['gdbus:Collections', 'gdbus:Locked', 'gdbus:Locked'];
      assert.deepEqual(commands, [operation.command, ...locks, 'search', ...locks]);
    });

    for (const collections of ['locked', 'lock-unreadable', 'none', 'error', 'garbage', 'hangs', 'unlocks-during-search', 'opens-during-search']) {
      it(`${operation.name}: an empty search with ${collections} collection evidence stays a read error`, () => {
        const { backend } = fakeSecretTool('absent', collections);
        const error = thrownBy(() => operation.run(backend));
        assert.equal(isCredentialNotFound(error), false);
        assert.equal((error as { status?: unknown }).status, 1);
      });
    }

    it(`${operation.name}: an absent item stays a read error when libsecret targets another bus name`, (t) => {
      t.after(() => { delete process.env.SECRET_SERVICE_BUS_NAME; });
      process.env.SECRET_SERVICE_BUS_NAME = 'org.example.secrets';
      const { backend, commands } = fakeSecretTool('absent');
      const error = thrownBy(() => operation.run(backend));
      assert.equal(isCredentialNotFound(error), false);
      assert.deepEqual(commands, [operation.command]);
    });

    it(`${operation.name}: a present item a lookup or clear could not reach stays a read error`, () => {
      const { backend, commands } = fakeSecretTool('locked');
      const error = thrownBy(() => operation.run(backend));
      assert.equal(isCredentialNotFound(error), false);
      assert.equal((error as { status?: unknown }).status, 1);
      assert.ok(commands.includes('search'));
    });

    for (const [mode, message] of [
      ['no-dbus', /Cannot autolaunch D-Bus/],
      ['locked-message', /Cannot get secret of a locked object/],
      ['lookup-message', /Permission denied/],
    ] as const) {
      it(`${operation.name}: a ${mode} failure with a message stays a read error and is not probed`, () => {
        const { backend, commands } = fakeSecretTool(mode);
        const error = thrownBy(() => operation.run(backend));
        assert.equal(isCredentialNotFound(error), false);
        assert.match((error as Error).message, message);
        assert.deepEqual(commands, [operation.command]);
      });
    }

    it(`${operation.name}: a silent non-1 exit stays a read error`, () => {
      const { backend, commands } = fakeSecretTool('silent-exit-2');
      const error = thrownBy(() => operation.run(backend));
      assert.equal(isCredentialNotFound(error), false);
      assert.equal((error as { status?: unknown }).status, 2);
      assert.deepEqual(commands, [operation.command]);
    });

    for (const mode of ['search-fails', 'search-hangs', 'search-garbage']) {
      it(`${operation.name}: an inconclusive ${mode} probe keeps the original read error`, () => {
        const { backend, commands } = fakeSecretTool(mode);
        const error = thrownBy(() => operation.run(backend));
        assert.equal(isCredentialNotFound(error), false);
        assert.equal((error as { status?: unknown }).status, 1);
        assert.ok(commands.includes('search'));
      });
    }
  }

  it('get: a hung lookup is a timeout, not not-found', () => {
    const { backend, commands } = fakeSecretTool('lookup-hangs');
    const error = thrownBy(() => backend.getSync(SERVICE, ACCOUNT));
    assert.equal(isCredentialNotFound(error), false);
    assert.equal(isSecurityTimeout(error), true);
    assert.deepEqual(commands, ['lookup']);
  });

  it('get and delete of a present item succeed without a probe', () => {
    const { backend, commands } = fakeSecretTool('present');
    assert.equal(backend.getSync(SERVICE, ACCOUNT), 'secret-value');
    backend.deleteSync(SERVICE, ACCOUNT);
    assert.deepEqual(commands, ['lookup', 'clear']);
  });

  it('a Codex slot read reports removed for an absent item and transient for an unreachable one', () => {
    const absent = thrownBy(() => fakeSecretTool('absent').backend.getSync(SERVICE, ACCOUNT));
    const locked = thrownBy(() => fakeSecretTool('locked').backend.getSync(SERVICE, ACCOUNT));
    assert.equal(codexSlotReadFailure(absent), 'slot-removed');
    assert.equal(codexSlotReadFailure(locked), 'transient');
  });
});
