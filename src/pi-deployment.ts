import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { releaseDigest } from './release';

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

export function piDeploymentDigest(extension: string, redact: string, ownerDocument: string): string {
  return createHash('sha256')
    .update(releaseDigest(extension))
    .update('\0src/redact.ts\0')
    .update(readFileSync(redact))
    .update('\0src/pi-owner-document.ts\0')
    .update(readFileSync(ownerDocument))
    .digest('hex');
}

/**
 * The deployment digest `qlb pi deploy` records as `pi.extensionHash`, read from the qlb-pi installed under `home`:
 * null when none is installed, undefined when it cannot be read. A deploy through another database changes it without
 * touching this database's record.
 */
export function readInstalledPiDeployment(home: string): string | null | undefined {
  try {
    const target = piExtensionTarget(home);
    if (lstatSync(target, { throwIfNoEntry: false }) === undefined) return null;
    const sharedSrcDir = piSharedSrcDirFor(target);
    return piDeploymentDigest(target, join(sharedSrcDir, 'redact.ts'), join(sharedSrcDir, 'pi-owner-document.ts'));
  } catch {
    return undefined;
  }
}
