import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { qlbHomeDir } from './home';
import { currentReleaseSha, releaseDigest } from './release';
import { withPiAuthLock } from './pi-migrate';
import { identitySource, procNow } from './process-sighting';
import { openStore } from './store';

export interface PiDeployPlan {
  source: string;
  target: string;
  hash: string;
}

export interface PiDeployOptions {
  home?: string;
  appDir?: string;
  dbPath: string;
  dryRun?: boolean;
  now?: () => number;
  /** Injectable filesystem rename for failure-path tests. */
  rename?: typeof renameSync;
  /** Injectable filesystem device lookup for cross-volume layout tests. */
  deviceOf?: (path: string) => number;
  /**
   * The deploy moment as a `/proc` start, recorded in `pi.deployedBoot` (empty when it returns null), so the Linux
   * stale-session check never compares wall clocks. It is called inside the write transaction that also records, in
   * `pi.deployedBootMigratedAt`, the `pi.anthropic.migratedAt` it reads there, which shows that migration came first.
   * Null records nothing; the default reads `/proc` where QLB reads process starts from it (Linux) and is null elsewhere.
   */
  bootPoint?: (() => string | null) | null;
}

export interface PiDeployResult extends PiDeployPlan {
  deployedAt?: number;
  dryRun: boolean;
}

/** The disposable test release tree mirrors production's ~/.qlb/app layout. */
export function piReleaseAppDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.QLB_TEST_MODE === '1' && env.QLB_HOME
    ? join(home, 'app')
    : join(home, '.qlb', 'app');
}

export function piExtensionTarget(home: string): string {
  return join(home, '.pi', 'agent', 'extensions', 'qlb-pi');
}

/** Returns the shared-source directory adjacent to an extension's resolved extensions directory. */
export function piSharedSrcDirFor(extensionDir: string): string {
  const extensionsDir = dirname(extensionDir);
  try {
    return join(dirname(realpathSync(extensionsDir)), 'src');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return join(dirname(extensionsDir), 'src');
    throw error;
  }
}

export function piSharedSrcDir(home: string): string {
  return piSharedSrcDirFor(piExtensionTarget(home));
}

export function piRedactTarget(home: string): string {
  return join(piSharedSrcDir(home), 'redact.ts');
}

export function piDeploymentDigest(extension: string, redact: string, ownerDocument: string): string {
  return createHash('sha256')
    .update(releaseDigest(extension))
    .update('\0src/redact.ts\0')
    .update(readFileSync(redact))
    .update('\0src/pi-owner-document.ts\0')
    .update(readFileSync(ownerDocument))
    .digest('hex');
}

/** Locates and hashes the extension built into the release selected by `current`. */
export function piDeployPlan(options: Pick<PiDeployOptions, 'home' | 'appDir'> = {}): PiDeployPlan {
  const home = options.home ?? qlbHomeDir();
  const appDir = options.appDir ?? piReleaseAppDir(home);
  const sha = currentReleaseSha(appDir);
  if (!sha) throw new Error(`current release is missing or invalid under ${appDir}; run qlb release install first`);
  const source = join(appDir, sha, 'extensions', 'qlb-pi');
  try {
    if (!lstatSync(source).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error(`current release does not contain qlb-pi at ${source}`);
  }
  const redact = join(appDir, sha, 'src', 'redact.ts');
  try {
    if (!lstatSync(redact).isFile()) throw new Error('not a file');
  } catch {
    throw new Error(`current release does not contain redact.ts at ${redact}`);
  }
  const ownerDocument = join(appDir, sha, 'src', 'pi-owner-document.ts');
  try {
    if (!lstatSync(ownerDocument).isFile()) throw new Error('not a file');
  } catch {
    throw new Error(`current release does not contain pi-owner-document.ts at ${ownerDocument}`);
  }
  return { source, target: piExtensionTarget(home), hash: piDeploymentDigest(source, redact, ownerDocument) };
}

function sweepStaging(stagingRoot: string, extensionParent: string): void {
  for (const dir of [stagingRoot, extensionParent]) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        // Shared-source temp files live only in stagingRoot; never sweep their prefixes from Pi's extensions dir.
        if (entry.name.startsWith('.qlb-pi-') || (dir === stagingRoot && (entry.name.startsWith('.redact-') || entry.name.startsWith('.owner-document-')))) {
          rmSync(join(dir, entry.name), { recursive: true, force: true });
        }
      }
    } catch {
      // A missing directory has no stale staging entries to remove.
    }
  }
}

/**
 * Publishes the extension and its shared source files from staging outside extensions/.
 * Existing complete targets are restored if any publish rename fails.
 */
function replaceDeployment(
  source: string,
  redactSource: string,
  ownerDocumentSource: string,
  target: string,
  redactTarget: string,
  ownerDocumentTarget: string,
  rename: typeof renameSync,
  deviceOf: (path: string) => number,
  markPending: () => void,
): void {
  const extensionParent = dirname(target);
  const stagingRoot = join(dirname(dirname(target)), '.qlb-pi-staging');
  const nonce = `${process.pid}-${Date.now()}`;
  const staging = join(stagingRoot, `.qlb-pi-${nonce}.tmp`);
  const stagedRedact = join(stagingRoot, `.redact-${nonce}.tmp`);
  const stagedOwnerDocument = join(stagingRoot, `.owner-document-${nonce}.tmp`);
  const previous = join(stagingRoot, `.qlb-pi-${nonce}.previous`);
  const previousRedact = join(stagingRoot, `.redact-${nonce}.previous`);
  const previousOwnerDocument = join(stagingRoot, `.owner-document-${nonce}.previous`);
  let movedPrevious = false;
  let movedPreviousRedact = false;
  let movedPreviousOwnerDocument = false;
  let publishedExtension = false;
  let publishedRedact = false;
  let publishedOwnerDocument = false;
  let published = false;
  try {
    mkdirSync(extensionParent, { recursive: true, mode: 0o755 });
    mkdirSync(dirname(redactTarget), { recursive: true, mode: 0o755 });
    mkdirSync(dirname(ownerDocumentTarget), { recursive: true, mode: 0o755 });
    mkdirSync(stagingRoot, { recursive: true, mode: 0o755 });
    const devices = [stagingRoot, extensionParent, dirname(redactTarget)].map(deviceOf);
    if (devices.some((device) => device !== devices[0])) {
      throw new Error('qlb pi deploy: the Pi extensions folder and ~/.pi/agent are on different volumes; this layout is not supported');
    }
    sweepStaging(stagingRoot, extensionParent);
    cpSync(source, staging, { recursive: true, dereference: true, errorOnExist: true, force: false });
    cpSync(redactSource, stagedRedact, { dereference: true, errorOnExist: true, force: false });
    cpSync(ownerDocumentSource, stagedOwnerDocument, { dereference: true, errorOnExist: true, force: false });
    markPending();
    if (existsSync(target)) { rename(target, previous); movedPrevious = true; }
    if (existsSync(redactTarget)) { rename(redactTarget, previousRedact); movedPreviousRedact = true; }
    if (existsSync(ownerDocumentTarget)) { rename(ownerDocumentTarget, previousOwnerDocument); movedPreviousOwnerDocument = true; }
    rename(staging, target);
    publishedExtension = true;
    rename(stagedRedact, redactTarget);
    publishedRedact = true;
    rename(stagedOwnerDocument, ownerDocumentTarget);
    publishedOwnerDocument = true;
    published = true;
  } catch (err) {
    // Restore the extension before its shared source files so a second publish
    // failure cannot leave a new extension paired with prior schema rules.
    try {
      if (publishedExtension && existsSync(target)) rmSync(target, { recursive: true, force: true });
      if (movedPrevious && existsSync(previous)) rename(previous, target);
    } catch { /* Preserve the original error. */ }
    try {
      if (publishedRedact && existsSync(redactTarget)) rmSync(redactTarget, { recursive: true, force: true });
      if (movedPreviousRedact && existsSync(previousRedact)) rename(previousRedact, redactTarget);
    } catch { /* Preserve the original error. */ }
    try {
      if (publishedOwnerDocument && existsSync(ownerDocumentTarget)) rmSync(ownerDocumentTarget, { recursive: true, force: true });
      if (movedPreviousOwnerDocument && existsSync(previousOwnerDocument)) rename(previousOwnerDocument, ownerDocumentTarget);
    } catch { /* Preserve the original error. */ }
    throw err;
  } finally {
    for (const path of [staging, stagedRedact, stagedOwnerDocument]) if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    if (published) {
      for (const path of [previous, previousRedact, previousOwnerDocument]) if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    }
  }
}

/** Copies the extension from the installed release and records its deployed bytes. */
export function deployPiExtension(options: PiDeployOptions): PiDeployResult {
  const plan = piDeployPlan(options);
  if (options.dryRun) return { ...plan, dryRun: true };

  const lock = join(dirname(piSharedSrcDirFor(plan.target)), '.qlb-pi-deploy');
  mkdirSync(dirname(lock), { recursive: true, mode: 0o755 });
  try {
    return withPiAuthLock(lock, () => publishAndRecord(options, plan), { staleMs: 1_000 });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'pi-auth-locked') {
      throw new Error(`another qlb pi deploy holds ${lock}.lock; if none is running, remove that directory and deploy again`);
    }
    throw error;
  }
}

function defaultBootPoint(): (() => string | null) | null {
  return identitySource() === 'proc' ? () => procNow() : null;
}

function publishAndRecord(options: PiDeployOptions, plan: PiDeployPlan): PiDeployResult {
  const releaseRoot = dirname(dirname(plan.source));
  const sharedSrcDir = piSharedSrcDirFor(plan.target);
  const store = openStore(options.dbPath);
  try {
    replaceDeployment(
      plan.source,
      join(releaseRoot, 'src', 'redact.ts'),
      join(releaseRoot, 'src', 'pi-owner-document.ts'),
      plan.target,
      join(sharedSrcDir, 'redact.ts'),
      join(sharedSrcDir, 'pi-owner-document.ts'),
      options.rename ?? renameSync,
      options.deviceOf ?? ((path) => statSync(path).dev),
      () => store.setConfig('pi.deployPending', plan.hash),
    );
    const deployedAt = Math.floor((options.now ?? Date.now)() / 1000);
    const bootPoint = options.bootPoint === undefined ? defaultBootPoint() : options.bootPoint;
    store.runImmediate(() => {
      // Sampled under the write lock, so no migration can commit between this point and the read beside it.
      if (bootPoint !== null) {
        store.setConfig('pi.deployedBoot', bootPoint() ?? '');
        store.setConfig('pi.deployedBootMigratedAt', store.getConfig('pi.anthropic.migratedAt') ?? '');
      }
      store.setConfig('pi.deployedAt', String(deployedAt));
      store.setConfig('pi.extensionHash', plan.hash);
      store.setConfig('pi.deployPending', '');
    });
    return { ...plan, deployedAt, dryRun: false };
  } finally {
    store.close();
  }
}
