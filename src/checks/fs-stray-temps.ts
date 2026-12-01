import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { claudeConfigHome } from '../cc-paths';
import { listStrayTemps } from '../fsutil';
import { qlbHomeDir } from '../home';
import { check } from './_check';

export default check('fs:stray-temps');

/** The temp name CodexSlots gives a stash body. listStrayTemps must not match it: its sweep deletes what it lists. */
const UNPUBLISHED_STASH = /^\..+\.tmp\.[1-9]\d*\.[a-f0-9]{16}$/;
const UNPUBLISHED_STASH_MIN_AGE_MS = 60_000;

export interface StrayTempsCheckOptions {
  directories?: readonly string[];
  stashRoot?: string;
  exists?: (path: string) => boolean;
  list?: (path: string) => string[];
}

/** Published directories where QLB's atomic writes can leave an interrupted temp. */
export function strayTempDirectories(home = qlbHomeDir()): string[] {
  const backupDir = join(home, '.qlb', 'backups', 'pi-auth');
  const backupRoot = join(backupDir, 'by-auth');
  const directories = [
    join(home, '.qlb'),
    join(home, '.qlb', 'journal'),
    claudeConfigHome({ home }),
    home,
    join(home, 'Library', 'LaunchAgents'),
    join(home, '.codex'),
    join(home, '.pi', 'agent'),
    backupDir,
  ];
  try {
    if (lstatSync(backupRoot).isDirectory()) {
      for (const entry of readdirSync(backupRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name)) directories.push(join(backupRoot, entry.name));
      }
    }
  } catch {}
  return directories;
}

function listUnpublishedStashes(root: string): string[] {
  const newest = Date.now() - UNPUBLISHED_STASH_MIN_AGE_MS;
  return readdirSync(root).filter((name) => UNPUBLISHED_STASH.test(name)).map((name) => join(root, name)).filter((path) => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    // A second link means the body was published.
    return stat !== undefined && stat.size > 0 && stat.nlink === 1 && stat.mtimeMs <= newest;
  });
}

/** Lists abandoned QLB atomic-write temps without reading their contents or mutating the filesystem. */
export function strayTempsCheck(options: StrayTempsCheckOptions = {}) {
  const exists = options.exists ?? existsSync;
  const unreadableDirectories: string[] = [];
  const scan = (directory: string, list: (path: string) => string[]): string[] => {
    if (!exists(directory)) return [];
    try {
      return list(directory);
    } catch {
      unreadableDirectories.push(directory);
      return [];
    }
  };
  const directories = [...new Set((options.directories ?? strayTempDirectories()).map((directory) => resolve(directory)))];
  const paths = directories.flatMap((directory) => scan(directory, options.list ?? listStrayTemps));
  const unpublishedStashes = options.stashRoot ? scan(options.stashRoot, listUnpublishedStashes) : [];
  if (paths.length === 0 && unpublishedStashes.length === 0 && unreadableDirectories.length === 0) {
    return {
      name: 'fs:stray-temps' as const, level: 'PASS' as const, message: 'no stray temporary files found',
    };
  }
  const findings = [
    paths.length > 0 ? `${paths.length} stray temporary ${paths.length === 1 ? 'file' : 'files'} found: ${paths.join(', ')}` : '',
    unpublishedStashes.length > 0 ? `${unpublishedStashes.length} unpublished credential ${unpublishedStashes.length === 1 ? 'stash' : 'stashes'} found, possibly the only copy of a login (do not delete until that login works again): ${unpublishedStashes.join(', ')}` : '',
    unreadableDirectories.length > 0 ? `unable to inspect stray temporary files in ${unreadableDirectories.join(', ')}` : '',
  ].filter(Boolean).join('; ');
  return {
    name: 'fs:stray-temps' as const,
    level: 'WARN' as const,
    message: findings,
    detail: { paths, unreadableDirectories, ...(unpublishedStashes.length > 0 ? { unpublishedStashes } : {}) },
  };
}
