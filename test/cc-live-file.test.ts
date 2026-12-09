import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  fstatSync,
  type fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  type renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LiveClaudeFileRefused, readLiveClaudeFile, writeLiveClaudeFile, type LiveClaudeFileRefusal } from '../src/cc-live-file';

const OLD_ACCESS = 'sk-ant-oat01-live-file-canary-old-access';
const OLD_REFRESH = 'sk-ant-ort01-live-file-canary-old-refresh';
const NEW_ACCESS = 'sk-ant-oat01-live-file-canary-new-access';
const NEW_REFRESH = 'sk-ant-ort01-live-file-canary-new-refresh';
const TOKENS = [OLD_ACCESS, OLD_REFRESH, NEW_ACCESS, NEW_REFRESH];

const OLD_OAUTH = { accessToken: OLD_ACCESS, refreshToken: OLD_REFRESH, expiresAt: 1_800_000_000_000, scopes: ['user:inference'] };
const NEW_OAUTH = { accessToken: NEW_ACCESS, refreshToken: NEW_REFRESH, expiresAt: 1_800_000_360_000, scopes: ['user:inference'] };
const OLD_TEXT = JSON.stringify({ claudeAiOauth: OLD_OAUTH });
const NEW_CREDENTIALS = JSON.stringify({ claudeAiOauth: NEW_OAUTH });
const ROOT_IGNORES_MODES = process.getuid?.() === 0 && 'root ignores file modes';
const CRASH_CHILD = join(__dirname, '..', 'test-support', 'live-file-crash-child.js');

const mutableFs = require('node:fs') as {
  fsyncSync: typeof fsyncSync;
  renameSync: typeof renameSync;
  readFileSync: typeof readFileSync;
};

interface Fixture { home: string; configHome: string; realDir: string; file: string }

let root: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'qlb-live-file-')));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A home whose ~/.claude is an ordinary directory, with Claude Code's ~/.claude.json present. */
function plainHome(): Fixture {
  const home = join(root, 'home');
  const configHome = join(home, '.claude');
  mkdirSync(configHome, { recursive: true });
  writeFileSync(join(home, '.claude.json'), '{}');
  return { home, configHome, realDir: configHome, file: join(configHome, '.credentials.json') };
}

/** The fm-crew-1 layout: ~/.claude is a symlink into another directory. */
function symlinkedHome(): Fixture {
  const home = join(root, 'home');
  const realDir = join(root, 'vault', 'claude-config');
  mkdirSync(home, { recursive: true });
  mkdirSync(realDir, { recursive: true });
  symlinkSync(realDir, join(home, '.claude'));
  writeFileSync(join(home, '.claude.json'), '{}');
  return { home, configHome: join(home, '.claude'), realDir, file: join(realDir, '.credentials.json') };
}

function read(f: Fixture) {
  return readLiveClaudeFile({ home: f.home, env: {} });
}

function publish(f: Fixture, credentials = NEW_CREDENTIALS, assertLocksHeld: () => void = () => {}): void {
  writeLiveClaudeFile(credentials, { home: f.home, env: {}, assertLocksHeld });
}

function temps(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

/** V8's SyntaxError quotes about ten characters of source, so a fragment counts as a leak too. */
function assertNoTokens(text: string): void {
  for (const token of TOKENS) assert.equal(text.includes(token), false, `token text leaked: ${text}`);
  assert.equal(text.includes('sk-ant-'), false, `token fragment leaked: ${text}`);
}

function refused(code: LiveClaudeFileRefusal) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof LiveClaudeFileRefused, `expected a refusal, got ${String(error)}`);
    assert.equal(error.code, code);
    assertNoTokens(error.message);
    return true;
  };
}

function git(cwd: string, ...args: string[]): void {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const result = spawnSync('git', ['-c', 'user.name=qlb', '-c', 'user.email=qlb@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

function crashChild(f: Fixture, point: 'before-rename' | 'after-rename'): void {
  const result = spawnSync(process.execPath, [CRASH_CHILD, f.home, point, NEW_CREDENTIALS], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.signal, 'SIGKILL', `child did not crash at ${point}: status ${result.status} ${result.stderr}`);
}

describe('readLiveClaudeFile', () => {
  it('reads a missing file as absent', () => {
    assert.deepEqual(read(plainHome()), { kind: 'absent' });
  });

  it('returns the file Claude Code wrote, byte for byte', () => {
    const f = symlinkedHome();
    const text = JSON.stringify({ claudeAiOauth: OLD_OAUTH, mcpOAuth: { server: { accessToken: 'mcp' } } });
    writeFileSync(f.file, text, { mode: 0o600 });
    assert.deepEqual(read(f), { kind: 'present', credentials: text });
  });

  it('reads through CLAUDE_CONFIG_DIR', () => {
    const configDir = join(root, 'profile');
    mkdirSync(configDir);
    writeFileSync(join(configDir, '.credentials.json'), OLD_TEXT);
    assert.deepEqual(readLiveClaudeFile({ home: join(root, 'unused-home'), env: { CLAUDE_CONFIG_DIR: configDir } }), { kind: 'present', credentials: OLD_TEXT });
  });

  it('reads EACCES as unreadable, never absent', { skip: ROOT_IGNORES_MODES }, () => {
    const f = plainHome();
    writeFileSync(f.file, OLD_TEXT);
    chmodSync(f.file, 0o000);
    const result = read(f);
    assert.equal(result.kind, 'unreadable');
    assert.match(result.kind === 'unreadable' ? result.reason : '', /EACCES/);
  });

  it('reads a directory in the file\'s place as unreadable', () => {
    const f = plainHome();
    mkdirSync(f.file);
    assert.equal(read(f).kind, 'unreadable');
  });

  it('reads malformed JSON and every wrong shape as unreadable, with no token text in the reason', () => {
    const f = plainHome();
    for (const text of [
      `{"claudeAiOauth":{"accessToken":"${OLD_ACCESS}","refreshToken":"${OLD_REFRESH}"`,
      `{"claudeAiOauth":{"accessToken":${OLD_ACCESS}}}`,
      `["${OLD_ACCESS}"]`,
      `"${OLD_ACCESS}"`,
      'null',
      '',
      '{}',
      `{"claudeAiOauth":"${OLD_ACCESS}"}`,
      '{"claudeAiOauth":null}',
      `{"claudeAiOauth":["${OLD_REFRESH}"]}`,
      '{"mcpOAuth":{}}',
    ]) {
      writeFileSync(f.file, text);
      const result = read(f);
      assert.equal(result.kind, 'unreadable', `read ${JSON.stringify(text)} as ${result.kind}`);
      assertNoTokens(JSON.stringify(result));
    }
  });

  it('reads a file that changes between its two reads as unreadable', (t) => {
    const f = plainHome();
    writeFileSync(f.file, OLD_TEXT);
    let reads = 0;
    t.mock.method(mutableFs, 'readFileSync', () => (reads++ === 0 ? OLD_TEXT : NEW_CREDENTIALS));
    const result = read(f);
    assert.equal(reads, 2);
    assert.equal(result.kind, 'unreadable');
    assertNoTokens(JSON.stringify(result));
  });
});

describe('writeLiveClaudeFile', () => {
  it('publishes the login at mode 0600 in a plain config directory, in Claude Code\'s own JSON form', () => {
    const f = plainHome();
    publish(f);
    assert.equal(readFileSync(f.file, 'utf8'), NEW_CREDENTIALS);
    assert.equal(mode(f.file), 0o600);
    assert.deepEqual(temps(f.realDir), []);
    assert.deepEqual(read(f), { kind: 'present', credentials: NEW_CREDENTIALS });
  });

  it('publishes into the real directory and leaves ~/.claude a symlink', () => {
    const f = symlinkedHome();
    writeFileSync(f.file, OLD_TEXT, { mode: 0o644 });
    publish(f);
    assert.equal(lstatSync(f.configHome).isSymbolicLink(), true);
    assert.equal(readlinkSync(f.configHome), f.realDir);
    assert.equal(lstatSync(f.file).isFile(), true);
    assert.equal(readFileSync(f.file, 'utf8'), NEW_CREDENTIALS);
    assert.equal(mode(f.file), 0o600);
    assert.deepEqual(temps(f.realDir), []);
    assert.deepEqual(readdirSync(f.home).sort(), ['.claude', '.claude.json']);
  });

  it('publishes through CLAUDE_CONFIG_DIR, whose .claude.json lives in that directory', () => {
    const realDir = join(root, 'vault', 'profile');
    mkdirSync(realDir, { recursive: true });
    const configDir = join(root, 'profile-link');
    symlinkSync(realDir, configDir);
    writeFileSync(join(realDir, '.claude.json'), '{}');
    const options = { home: join(root, 'unused-home'), env: { CLAUDE_CONFIG_DIR: configDir } };
    writeLiveClaudeFile(NEW_CREDENTIALS, { ...options, assertLocksHeld: () => {} });
    assert.equal(lstatSync(configDir).isSymbolicLink(), true);
    assert.equal(readFileSync(join(realDir, '.credentials.json'), 'utf8'), NEW_CREDENTIALS);
    assert.deepEqual(readLiveClaudeFile(options), { kind: 'present', credentials: NEW_CREDENTIALS });
  });

  it('replaces only claudeAiOauth and keeps every other key Claude Code stored, in order', () => {
    const f = symlinkedHome();
    const fileMcp = { server: { accessToken: 'file-mcp' } };
    writeFileSync(f.file, JSON.stringify({ mcpOAuth: fileMcp, claudeAiOauth: OLD_OAUTH, futureKey: { kept: [1, 2] } }));
    publish(f, JSON.stringify({ claudeAiOauth: NEW_OAUTH, mcpOAuth: { server: { accessToken: 'slot-mcp' } } }));
    assert.equal(readFileSync(f.file, 'utf8'), JSON.stringify({ mcpOAuth: fileMcp, claudeAiOauth: NEW_OAUTH, futureKey: { kept: [1, 2] } }));
  });

  it('adds the login to an existing file that holds none yet', () => {
    const f = plainHome();
    writeFileSync(f.file, '{"mcpOAuth":{}}');
    publish(f);
    assert.equal(readFileSync(f.file, 'utf8'), JSON.stringify({ mcpOAuth: {}, claudeAiOauth: NEW_OAUTH }));
  });

  it('refuses to clobber an unreadable existing file and leaves it unchanged', () => {
    const f = symlinkedHome();
    for (const text of [`{"claudeAiOauth":{"accessToken":"${OLD_ACCESS}"`, `{"claudeAiOauth":{"accessToken":${OLD_ACCESS}}}`, `["${OLD_REFRESH}"]`, 'null', '']) {
      writeFileSync(f.file, text);
      let hookRuns = 0;
      assert.throws(() => publish(f, NEW_CREDENTIALS, () => { hookRuns += 1; }), refused('live-credentials-unreadable'));
      assert.equal(readFileSync(f.file, 'utf8'), text);
      assert.equal(hookRuns, 0);
      assert.deepEqual(temps(f.realDir), []);
    }
  });

  it('refuses to clobber a file it may not read', { skip: ROOT_IGNORES_MODES }, () => {
    const f = plainHome();
    writeFileSync(f.file, OLD_TEXT);
    chmodSync(f.file, 0o000);
    assert.throws(() => publish(f), refused('live-credentials-unreadable'));
    chmodSync(f.file, 0o600);
    assert.equal(readFileSync(f.file, 'utf8'), OLD_TEXT);
    assert.deepEqual(temps(f.realDir), []);
  });

  it('refuses a symlinked .credentials.json and leaves the link and its target alone', () => {
    const f = symlinkedHome();
    const elsewhere = join(root, 'elsewhere.json');
    writeFileSync(elsewhere, OLD_TEXT);
    symlinkSync(elsewhere, f.file);
    assert.throws(() => publish(f), refused('live-credentials-symlink'));
    assert.equal(lstatSync(f.file).isSymbolicLink(), true);
    assert.equal(readFileSync(elsewhere, 'utf8'), OLD_TEXT);
    assert.deepEqual(temps(f.realDir), []);
  });

  it('refuses when Claude Code has no global config or no config directory', () => {
    const f = symlinkedHome();
    rmSync(join(f.home, '.claude.json'));
    assert.throws(() => publish(f), refused('claude-config-missing'));
    assert.deepEqual(readdirSync(f.realDir), []);

    const bare = join(root, 'bare-home');
    mkdirSync(bare);
    writeFileSync(join(bare, '.claude.json'), '{}');
    assert.throws(() => writeLiveClaudeFile(NEW_CREDENTIALS, { home: bare, env: {}, assertLocksHeld: () => {} }), refused('claude-config-missing'));
    assert.deepEqual(readdirSync(bare), ['.claude.json']);
  });

  it('refuses a credential with no claudeAiOauth object, with no token text in the error', () => {
    const f = plainHome();
    writeFileSync(f.file, OLD_TEXT);
    for (const credentials of [
      'sk-ant-api03-live-file-canary-key',
      `{"claudeAiOauth":{"accessToken":${NEW_ACCESS}}}`,
      `{"claudeAiOauth":"${NEW_ACCESS}"}`,
      `{"claudeAiOauth":{"accessToken":"${NEW_ACCESS}"`,
      `["${NEW_REFRESH}"]`,
      '{}',
    ]) {
      assert.throws(() => publish(f, credentials), refused('live-credentials-invalid'));
      assert.equal(readFileSync(f.file, 'utf8'), OLD_TEXT);
    }
  });

  describe('git', () => {
    it('refuses when the real directory is in a git work tree and the file is not ignored', () => {
      const f = symlinkedHome();
      git(join(root, 'vault'), 'init', '-q');
      writeFileSync(f.file, OLD_TEXT);
      assert.throws(() => publish(f), refused('claude-credentials-in-git'));
      assert.equal(readFileSync(f.file, 'utf8'), OLD_TEXT);
    });

    it('writes when the file is git-ignored and untracked', () => {
      const f = symlinkedHome();
      git(join(root, 'vault'), 'init', '-q');
      writeFileSync(join(f.realDir, '.gitignore'), '.credentials.json\n');
      writeFileSync(f.file, OLD_TEXT);
      publish(f);
      assert.equal(readFileSync(f.file, 'utf8'), NEW_CREDENTIALS);
    });

    it('refuses when the file is tracked, even once ignored', () => {
      const f = symlinkedHome();
      const repo = join(root, 'vault');
      git(repo, 'init', '-q');
      writeFileSync(f.file, OLD_TEXT);
      git(repo, 'add', '--', join('claude-config', '.credentials.json'));
      git(repo, 'commit', '-q', '-m', 'fixture');
      writeFileSync(join(f.realDir, '.gitignore'), '.credentials.json\n');
      assert.throws(() => publish(f), refused('claude-credentials-in-git'));
      assert.equal(readFileSync(f.file, 'utf8'), OLD_TEXT);
    });

    it('refuses when git cannot answer', () => {
      const f = symlinkedHome();
      writeFileSync(join(root, 'vault', '.git'), `gitdir: ${join(root, 'missing-git-dir')}\n`);
      writeFileSync(f.file, OLD_TEXT);
      assert.throws(() => publish(f), refused('claude-credentials-in-git'));
      assert.equal(readFileSync(f.file, 'utf8'), OLD_TEXT);
    });
  });

  it('fsyncs the new file before the rename and the real directory after it', (t) => {
    const f = symlinkedHome();
    writeFileSync(f.file, OLD_TEXT);
    const fsync = mutableFs.fsyncSync;
    const rename = mutableFs.renameSync;
    const events: string[] = [];
    t.mock.method(mutableFs, 'fsyncSync', (fd: number) => {
      const metadata = fstatSync(fd);
      events.push(`${metadata.isDirectory() ? 'dir' : 'file'}-fsync:${metadata.ino}`);
      fsync(fd);
    });
    t.mock.method(mutableFs, 'renameSync', (from: string, to: string) => {
      events.push(`rename:${basename(to)}`);
      rename(from, to);
    });
    publish(f);
    assert.deepEqual(events, [`file-fsync:${statSync(f.file).ino}`, 'rename:.credentials.json', `dir-fsync:${statSync(f.realDir).ino}`]);
  });

  it('runs the lock hook once, after the new file is complete and before the rename', () => {
    const f = symlinkedHome();
    writeFileSync(f.file, OLD_TEXT);
    const seen: { live: string; temps: string[]; tempText: string; tempMode: number }[] = [];
    publish(f, NEW_CREDENTIALS, () => {
      const pending = temps(f.realDir);
      const temp = join(f.realDir, pending[0] ?? 'missing');
      seen.push({ live: readFileSync(f.file, 'utf8'), temps: pending, tempText: readFileSync(temp, 'utf8'), tempMode: mode(temp) });
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.live, OLD_TEXT);
    assert.equal(seen[0]!.temps.length, 1);
    assert.equal(seen[0]!.tempText, NEW_CREDENTIALS);
    assert.equal(seen[0]!.tempMode, 0o600);
    assert.equal(readFileSync(f.file, 'utf8'), NEW_CREDENTIALS);
  });

  it('a throwing lock hook leaves the live file untouched and removes its temp', () => {
    const f = symlinkedHome();
    writeFileSync(f.file, OLD_TEXT);
    const lost = new Error('claude-lock-lost');
    assert.throws(() => publish(f, NEW_CREDENTIALS, () => { throw lost; }), (error) => error === lost);
    assert.equal(readFileSync(f.file, 'utf8'), OLD_TEXT);
    assert.deepEqual(temps(f.realDir), []);
  });

  it('a crash before the rename leaves the old login whole, and the next write removes its temp', () => {
    const f = symlinkedHome();
    writeFileSync(f.file, OLD_TEXT, { mode: 0o600 });
    crashChild(f, 'before-rename');
    assert.equal(readFileSync(f.file, 'utf8'), OLD_TEXT);
    assert.deepEqual(read(f), { kind: 'present', credentials: OLD_TEXT });
    const stranded = temps(f.realDir);
    assert.equal(stranded.length, 1);
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(join(f.realDir, stranded[0]!), old, old);

    publish(f);
    assert.deepEqual(temps(f.realDir), []);
    assert.equal(readFileSync(f.file, 'utf8'), NEW_CREDENTIALS);
  });

  it('a crash after the rename, before the directory sync, leaves the new login whole', () => {
    const f = symlinkedHome();
    writeFileSync(f.file, OLD_TEXT, { mode: 0o600 });
    crashChild(f, 'after-rename');
    assert.equal(readFileSync(f.file, 'utf8'), NEW_CREDENTIALS);
    assert.equal(mode(f.file), 0o600);
    assert.deepEqual(temps(f.realDir), []);
    assert.equal(lstatSync(f.configHome).isSymbolicLink(), true);
  });
});
