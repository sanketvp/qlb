import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

const PROVIDER_HOME_OVERRIDES = [
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'HERMES_HOME',
];

function isStrictlyBelow(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function refuse(reason: string): never {
  throw new Error(
    `QLB tests refuse to run: ${reason}. Run: export QLB_TEST_MODE=1 QLB_HOME="$(mktemp -d)"`,
  );
}

function existing(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}

function isolatedRoot(): string {
  if (process.env.QLB_TEST_MODE !== '1') refuse('QLB_TEST_MODE=1 is not set');
  const home = process.env.QLB_HOME ? existing(process.env.QLB_HOME) : null;
  if (home === null) refuse('QLB_HOME is not an existing directory');
  const realHome = realpathSync.native(userInfo().homedir);
  // macOS `mktemp -d` uses /var/folders even when TMPDIR is unset or points elsewhere.
  const tempRoots = [tmpdir(), '/tmp', '/var/folders'].map(existing).filter((root) => root !== null);
  if (tempRoots.includes(home) || !tempRoots.some((root) => isStrictlyBelow(home, root))) refuse('QLB_HOME is not below the OS temp directory');
  for (const [name, path] of [['QLB_HOME', home], ['TMPDIR', existing(tmpdir())]] as const) {
    if (path === realHome || (path !== null && /^\.[^.]/.test(relative(realHome, path)))) {
      refuse(`${name} is inside the account's real state`);
    }
  }
  return home;
}

function pinHome(root: string): void {
  const processHome = mkdtempSync(join(root, 'run-'));
  const osHome = join(processHome, 'os-home');
  mkdirSync(osHome);
  // The Python oracles run under interpreters uv keeps in the real home.
  process.env.UV_PYTHON_INSTALL_DIR ??= join(userInfo().homedir, '.local', 'share', 'uv', 'python');
  for (const key of Object.keys(process.env)) {
    const kept = key === 'QLB_HOME' || key === 'QLB_PI_PACKAGE_ROOT' || key.startsWith('QLB_TEST_');
    if (PROVIDER_HOME_OVERRIDES.includes(key) || (key.startsWith('QLB_') && !kept)) delete process.env[key];
  }
  process.env.QLB_HOME = processHome;
  process.env.HOME = osHome;
  process.env.USERPROFILE = osHome;
}

const isOptedInKeychainSuite = process.env.QLB_REAL_KEYCHAIN_TESTS === '1'
  && require.main !== undefined && basename(require.main.filename) === 'keychain-real.test.js';

if (!isOptedInKeychainSuite) {
  pinHome(isolatedRoot());
}
