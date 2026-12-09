import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { defaultConfig } from '../src/config';
import { parseArgs, prepareCommandArgv } from '../src/app';
import {
  createRawCredentialBackend, DB_OVERRIDE_COMMANDS, defaultCredentialBackendHost, isCredentialNotFound, LINUX_CRED_KEY_FILENAME, LINUX_CREDENTIALS_FILENAME,
  LinuxEncryptedFileBackend, selectBackendKind, type CredentialBackend,
} from '../src/credential-backends';
import { initGreenfield } from '../src/greenfield';
import { openStore } from '../src/store';
import { FakeHost, MACHINE_ID } from '../test-support/greenfield-fixtures';

const SERVICE = 'qlb:anthropic:pin-account';
const ACCOUNT = 'qlb';
const VALUE = JSON.stringify({ claudeAiOauth: { refreshToken: 'pin-refresh-marker-5c1e' } });
const OTHER_MACHINE_ID = 'fedcba9876543210fedcba9876543210';
const PIN_KEY = 'credentials.backend';

/** One command line per legacy command whose parser takes `--db` and opens that store in place of the configured one. */
const DB_OVERRIDE_COMMAND_LINES: readonly string[][] = [
  ['migrate', 'status'], ['policy', 'list'], ['codex', 'gate'], ['proxy'], ['consume', 'status', '--provider', 'anthropic'],
  ['retire', '--native', 'status', '--harness', 'claude-code'], ['retire', 'native', 'status', '--harness', 'claude-code'],
  ['native-resync', '--provider', 'anthropic', '--account', 'a'], ['override', 'list'], ['accounts', 'prune', '--account', 'a', '--confirm'],
  ['audit'],
];

interface Site { home: string; qlbDir: string; dbPath: string; host: FakeHost }

function site(): Site {
  const home = mkdtempSync(join(process.env.QLB_HOME!, 'pin-home-'));
  const root = mkdtempSync(join(process.env.QLB_HOME!, 'pin-root-'));
  return { home, qlbDir: join(home, '.qlb'), dbPath: defaultConfig(home).dbPath, host: new FakeHost(root) };
}

function pinnedSite(): Site {
  const s = site();
  const outcome = initGreenfield({ attested: true, dbPath: s.dbPath, home: s.home, env: { QLB_TEST_MODE: '1', QLB_HOME: s.home } },
    { ...s.host.deps(), site: { platform: 'linux', stage: 'm1' } });
  assert.equal(outcome.kind, 'initialised', JSON.stringify(outcome));
  return s;
}

function linuxBackend(s: Site, argv: string[] = []): CredentialBackend {
  const host = { ...defaultCredentialBackendHost(), platform: 'linux' as const, homedir: () => s.home };
  const options = { argv, env: { HOME: s.home, PATH: process.env.PATH }, root: s.host.root };
  return createRawCredentialBackend(host, options);
}

/** A read of a WAL store may leave SQLite's `-shm` and `-wal` sidecars, which hold no data of their own here. */
function snapshot(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !/-(shm|wal)$/.test(entry.name))
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path.slice(dir.length), entry.isFile() ? readFileSync(path).toString('hex') : '<dir>'];
    })
    .sort(([a], [b]) => a.localeCompare(b)));
}

function fileHex(path: string): string | null {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path).toString('hex') : null;
}

function assertRefusal(error: unknown, code: string): true {
  assert.equal((error as { code?: unknown }).code, code, String(error));
  assert.equal((error as { exitCode?: unknown }).exitCode, 3, String(error));
  assert.equal(isCredentialNotFound(error), false, 'a refusal never reads as an absent item');
  return true;
}

async function assertEveryCallRefuses(s: Site, backend: CredentialBackend, code: string): Promise<void> {
  const before = { dir: snapshot(s.qlbDir), db: fileHex(s.dbPath) };
  assert.throws(() => backend.getSync(SERVICE, ACCOUNT), (error) => assertRefusal(error, code), 'getSync');
  assert.throws(() => backend.setSync(SERVICE, ACCOUNT, VALUE), (error) => assertRefusal(error, code), 'setSync');
  assert.throws(() => backend.deleteSync(SERVICE, ACCOUNT), (error) => assertRefusal(error, code), 'deleteSync');
  await assert.rejects(backend.get(SERVICE, ACCOUNT), (error) => assertRefusal(error, code), 'get');
  await assert.rejects(backend.set(SERVICE, ACCOUNT, VALUE), (error) => assertRefusal(error, code), 'set');
  await assert.rejects(backend.delete(SERVICE, ACCOUNT), (error) => assertRefusal(error, code), 'delete');
  assert.deepEqual({ dir: snapshot(s.qlbDir), db: fileHex(s.dbPath) }, before);
}

function setPin(s: Site, value: string): void {
  const db = new DatabaseSync(s.dbPath);
  try { db.prepare('UPDATE config SET value = ? WHERE key = ?').run(value, PIN_KEY); } finally { db.close(); }
}

function readPin(s: Site): Record<string, unknown> {
  const db = new DatabaseSync(s.dbPath, { readOnly: true });
  try {
    return JSON.parse((db.prepare('SELECT value FROM config WHERE key = ?').get(PIN_KEY) as { value: string }).value) as Record<string, unknown>;
  } finally { db.close(); }
}

function foreignPair(): string {
  const dir = mkdtempSync(join(process.env.QLB_HOME!, 'pin-foreign-'));
  new LinuxEncryptedFileBackend({ dir }).setSync(SERVICE, ACCOUNT, VALUE);
  return dir;
}

describe('Linux credential backend selection', () => {
  it('is the file store with secret-tool on PATH and no override', () => {
    const bin = mkdtempSync(join(process.env.QLB_HOME!, 'pin-bin-'));
    const ran = join(bin, 'ran');
    writeFileSync(join(bin, 'secret-tool'), `#!/bin/sh\ntouch '${ran}'\n`);
    chmodSync(join(bin, 'secret-tool'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? ''}`;
    try {
      assert.equal(spawnSync('/bin/sh', ['-c', 'command -v secret-tool'], { encoding: 'utf8' }).stdout.trim(), join(bin, 'secret-tool'));
      const lookupSaysPresent = { platform: 'linux' as const, commandExists: () => true };
      assert.equal(selectBackendKind(lookupSaysPresent), 'linux-file');
      assert.equal(linuxBackend(site()).kind, 'linux-file');
      assert.equal(existsSync(ran), false, 'secret-tool never runs');
    } finally {
      process.env.PATH = path;
    }
  });
});

describe('the Linux credential pin check', () => {
  it('admits a store pinned to this host and its key: saves, reads and deletes, and a fresh backend reads what it saved', () => {
    const s = pinnedSite();
    assert.equal(readPin(s).kind, 'linux-file');
    linuxBackend(s).setSync(SERVICE, ACCOUNT, VALUE);
    assert.equal(linuxBackend(s).getSync(SERVICE, ACCOUNT), VALUE);
    assert.equal(readFileSync(join(s.qlbDir, LINUX_CREDENTIALS_FILENAME), 'utf8').includes('pin-refresh-marker'), false, 'stored encrypted');
    linuxBackend(s).deleteSync(SERVICE, ACCOUNT);
    assert.throws(() => linuxBackend(s).getSync(SERVICE, ACCOUNT), (error) => isCredentialNotFound(error));
  });

  it('refuses credential-backend-unpinned with no store, a store with no pin, and a store it cannot read', async () => {
    const none = site();
    await assertEveryCallRefuses(none, linuxBackend(none), 'credential-backend-unpinned');
    assert.equal(existsSync(none.dbPath), false, 'the check creates no store');

    const opened = site();
    openStore(opened.dbPath).close();
    await assertEveryCallRefuses(opened, linuxBackend(opened), 'credential-backend-unpinned');

    const unreadable = site();
    mkdirSync(unreadable.dbPath, { recursive: true });
    await assertEveryCallRefuses(unreadable, linuxBackend(unreadable), 'credential-backend-unpinned');
  });

  it('refuses credential-backend-changed for a libsecret pin and for a pin that does not parse', async () => {
    const s = pinnedSite();
    linuxBackend(s).setSync(SERVICE, ACCOUNT, VALUE);
    const pin = readPin(s);
    setPin(s, JSON.stringify({ ...pin, kind: 'linux-libsecret' }));
    await assertEveryCallRefuses(s, linuxBackend(s), 'credential-backend-changed');
    setPin(s, '{"kind":"linux-file"');
    await assertEveryCallRefuses(s, linuxBackend(s), 'credential-backend-changed');
  });

  it('refuses credential-host-changed on another machine id, and on an unreadable one without the D-Bus fallback', async () => {
    const s = pinnedSite();
    linuxBackend(s).setSync(SERVICE, ACCOUNT, VALUE);
    s.host.write('/etc/machine-id', `${OTHER_MACHINE_ID}\n`);
    await assertEveryCallRefuses(s, linuxBackend(s), 'credential-host-changed');

    rmSync(s.host.real('/etc/machine-id'));
    mkdirSync(s.host.real('/etc/machine-id'));
    s.host.write('/var/lib/dbus/machine-id', `${MACHINE_ID}\n`);
    await assertEveryCallRefuses(s, linuxBackend(s), 'credential-host-changed');

    rmSync(s.host.real('/etc/machine-id'), { recursive: true });
    assert.equal(linuxBackend(s).getSync(SERVICE, ACCOUNT), VALUE, 'a missing /etc/machine-id falls back to the D-Bus copy, as init reads it');
  });

  it('refuses credential-key-foreign for a restored pair, a replaced key and a missing key', async () => {
    const restored = pinnedSite();
    linuxBackend(restored).setSync(SERVICE, ACCOUNT, VALUE);
    const other = foreignPair();
    for (const name of [LINUX_CRED_KEY_FILENAME, LINUX_CREDENTIALS_FILENAME]) copyFileSync(join(other, name), join(restored.qlbDir, name));
    await assertEveryCallRefuses(restored, linuxBackend(restored), 'credential-key-foreign');

    const replaced = pinnedSite();
    linuxBackend(replaced).setSync(SERVICE, ACCOUNT, VALUE);
    copyFileSync(join(foreignPair(), LINUX_CRED_KEY_FILENAME), join(replaced.qlbDir, LINUX_CRED_KEY_FILENAME));
    await assertEveryCallRefuses(replaced, linuxBackend(replaced), 'credential-key-foreign');

    const missing = pinnedSite();
    rmSync(join(missing.qlbDir, LINUX_CRED_KEY_FILENAME));
    await assertEveryCallRefuses(missing, linuxBackend(missing), 'credential-key-foreign');
    assert.equal(existsSync(join(missing.qlbDir, LINUX_CRED_KEY_FILENAME)), false, 'no key is made in place of the pinned one');

    const unreadable = pinnedSite();
    rmSync(join(unreadable.qlbDir, LINUX_CRED_KEY_FILENAME));
    mkdirSync(join(unreadable.qlbDir, LINUX_CRED_KEY_FILENAME));
    await assertEveryCallRefuses(unreadable, linuxBackend(unreadable), 'credential-key-foreign');
  });

  it('reads the pin from the store resolved when the backend was built, not one a later config names', () => {
    const s = pinnedSite();
    const backend = linuxBackend(s);
    backend.setSync(SERVICE, ACCOUNT, VALUE);
    writeFileSync(defaultConfig(s.home).configPath, JSON.stringify({ dbPath: join(s.home, 'unpinned.db') }));
    assert.equal(backend.getSync(SERVICE, ACCOUNT), VALUE);
  });

  it('requires the pin in every store the command line names with --db as well', async () => {
    const s = pinnedSite();
    linuxBackend(s).setSync(SERVICE, ACCOUNT, VALUE);
    const copied = join(s.home, 'copied.db');
    openStore(copied).close();
    await assertEveryCallRefuses(s, linuxBackend(s, ['native-resync', '--db', copied]), 'credential-backend-unpinned');
    await assertEveryCallRefuses(s, linuxBackend(s, ['native-resync', '--db', s.dbPath, '--db', copied]), 'credential-backend-unpinned');
    await assertEveryCallRefuses(s, linuxBackend(s, ['native-resync', '--db', copied, '--db', s.dbPath]), 'credential-backend-unpinned');
    assert.equal(linuxBackend(s, ['native-resync', '--db', s.dbPath]).getSync(SERVICE, ACCOUNT), VALUE);
  });

  it('replaces the configured store only for commands whose parser reads --db in its place', () => {
    const marker = join(process.env.QLB_HOME!, 'marker.db');
    for (const line of DB_OVERRIDE_COMMAND_LINES) {
      assert.equal((parseArgs(prepareCommandArgv(['node', 'qlb', ...line, '--db', marker])) as { db?: unknown }).db, marker, line.join(' '));
    }
    const covered = DB_OVERRIDE_COMMAND_LINES.map((line) => DB_OVERRIDE_COMMANDS.find((words) => words.every((word, i) => line[i] === word))?.join(' '));
    assert.deepEqual([...new Set(covered)].sort(), DB_OVERRIDE_COMMANDS.map((words) => words.join(' ')).sort());
  });

  it('checks only the --db store for a command that opens it in place of the configured one', () => {
    const s = site();
    const elsewhere = join(s.home, 'elsewhere.db');
    const outcome = initGreenfield({ attested: true, dbPath: elsewhere, home: s.home, env: { QLB_TEST_MODE: '1', QLB_HOME: s.home } },
      { ...s.host.deps(), site: { platform: 'linux', stage: 'm1' } });
    assert.equal(outcome.kind, 'initialised', JSON.stringify(outcome));
    assert.equal(existsSync(s.dbPath), false, 'the configured store is absent');
    for (const words of DB_OVERRIDE_COMMAND_LINES) {
      const backend = linuxBackend(s, [...words, '--db', elsewhere]);
      backend.setSync(SERVICE, ACCOUNT, VALUE);
      assert.equal(backend.getSync(SERVICE, ACCOUNT), VALUE, words.join(' '));
      backend.deleteSync(SERVICE, ACCOUNT);
    }
    const moved = linuxBackend(s, ['--db-path', join(s.home, 'unpinned-default.db'), 'native-resync', '--db', elsewhere]);
    moved.setSync(SERVICE, ACCOUNT, VALUE);
    assert.equal(moved.getSync(SERVICE, ACCOUNT), VALUE, '--db replaces a --db-path store too');
    assert.equal(existsSync(s.dbPath), false, 'the check creates no store');
  });

  it('refuses an unpinned --db store though the configured store is pinned', async () => {
    const s = pinnedSite();
    linuxBackend(s).setSync(SERVICE, ACCOUNT, VALUE);
    const copied = join(s.home, 'copied.db');
    openStore(copied).close();
    for (const words of DB_OVERRIDE_COMMAND_LINES) {
      await assertEveryCallRefuses(s, linuxBackend(s, [...words, '--db', copied]), 'credential-backend-unpinned');
    }
  });

  it('checks the configured store when the command line names no --db store', async () => {
    const pinned = pinnedSite();
    assert.throws(() => linuxBackend(pinned, ['native-resync', '--provider', 'anthropic']).getSync(SERVICE, ACCOUNT), (error) => isCredentialNotFound(error));
    linuxBackend(pinned, ['native-resync', '--db']).setSync(SERVICE, ACCOUNT, VALUE);
    assert.equal(linuxBackend(pinned, ['native-resync']).getSync(SERVICE, ACCOUNT), VALUE);
    const unpinned = site();
    await assertEveryCallRefuses(unpinned, linuxBackend(unpinned, ['native-resync', '--provider', 'anthropic']), 'credential-backend-unpinned');
    await assertEveryCallRefuses(unpinned, linuxBackend(unpinned, ['native-resync', '--db']), 'credential-backend-unpinned');
  });

  it('checks the configured store and every --db for a command line that does not replace the configured store', async () => {
    const s = site();
    const elsewhere = join(s.home, 'elsewhere.db');
    const outcome = initGreenfield({ attested: true, dbPath: elsewhere, home: s.home, env: { QLB_TEST_MODE: '1', QLB_HOME: s.home } },
      { ...s.host.deps(), site: { platform: 'linux', stage: 'm1' } });
    assert.equal(outcome.kind, 'initialised', JSON.stringify(outcome));
    for (const words of [['status'], ['--json', 'native-resync'], ['gate', '--codex'], ['retire', 'cswap'], ['--db', elsewhere, 'native-resync'], ['switch', 'anthropic']]) {
      await assertEveryCallRefuses(s, linuxBackend(s, [...words, '--db', elsewhere]), 'credential-backend-unpinned');
    }
  });

  it('removes key leftovers of dead processes on a pinned save', () => {
    const s = pinnedSite();
    const deadPid = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    const dead = join(s.qlbDir, `.qlb-${LINUX_CRED_KEY_FILENAME}.${deadPid}.${'d'.repeat(16)}.tmp`);
    writeFileSync(dead, 'leftover', { mode: 0o600 });
    linuxBackend(s).setSync(SERVICE, ACCOUNT, VALUE);
    assert.equal(existsSync(dead), false);
  });

  it('runs before every call, not once per backend', async () => {
    const s = pinnedSite();
    const backend = linuxBackend(s);
    backend.setSync(SERVICE, ACCOUNT, VALUE);
    assert.equal(backend.getSync(SERVICE, ACCOUNT), VALUE);
    backend.deleteSync(SERVICE, ACCOUNT);
    backend.setSync(SERVICE, ACCOUNT, VALUE);
    s.host.write('/etc/machine-id', `${OTHER_MACHINE_ID}\n`);
    await assertEveryCallRefuses(s, backend, 'credential-host-changed');
  });

  it('reads a restored credential file alone under the pinned key as unreadable, not absent', () => {
    const s = pinnedSite();
    linuxBackend(s).setSync(SERVICE, ACCOUNT, VALUE);
    copyFileSync(join(foreignPair(), LINUX_CREDENTIALS_FILENAME), join(s.qlbDir, LINUX_CREDENTIALS_FILENAME));
    assert.throws(() => linuxBackend(s).getSync(SERVICE, ACCOUNT), (error) => {
      assert.equal(isCredentialNotFound(error), false, String(error));
      assert.doesNotMatch(String((error as { code?: unknown }).code), /^credential-/, String(error));
      return true;
    });
  });
});

describe('a Linux file store the pin check did not hand out', () => {
  it('refuses credential-backend-unverified from every get, set and delete outside test mode, before it touches its directory', async () => {
    const s = site();
    const store = new LinuxEncryptedFileBackend({ dir: s.qlbDir });
    const testMode = process.env.QLB_TEST_MODE;
    delete process.env.QLB_TEST_MODE;
    try {
      await assertEveryCallRefuses(s, store, 'credential-backend-unverified');
      assert.equal(existsSync(s.qlbDir), false);
    } finally {
      process.env.QLB_TEST_MODE = testMode;
    }
  });
});
