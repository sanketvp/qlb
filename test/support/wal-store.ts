import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SIDECAR = /qlb\.db-(wal|shm)$/;

export interface StoreContents {
  mode: string;
  userVersion: number;
  digest: string;
}

function withCopy<T>(dbPath: string, read: (copy: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-store-copy-'));
  try {
    const copy = join(dir, 'copy.db');
    copyFileSync(dbPath, copy);
    if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${copy}-wal`);
    return read(copy);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What any reader of the store sees, committed WAL frames included, read from a copy so the store itself is not opened. */
export function storeContents(dbPath: string): StoreContents {
  return withCopy(dbPath, (copy) => {
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const hash = createHash('sha256');
      const objects = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all() as Array<{ type: string; name: string; sql: string | null }>;
      for (const { type, name, sql } of objects) {
        hash.update(`${type}\0${name}\0${sql}\0`);
        if (type !== 'table') continue;
        const rows = db.prepare(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(row)).sort();
        for (const row of rows) hash.update(`${row}\0`);
      }
      const { user_version: userVersion } = db.prepare('PRAGMA user_version').get() as { user_version: number };
      return { mode: (statSync(dbPath).mode & 0o777).toString(8), userVersion, digest: hash.digest('hex') };
    } finally {
      db.close();
    }
  });
}

/** Leaves `sql` committed only in `<dbPath>-wal`, with no `-shm`, as after a crash or a copy. */
export function commitToWalOnly(dbPath: string, sql: string): void {
  withCopy(dbPath, (copy) => {
    const writer = new DatabaseSync(copy);
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec(sql);
      copyFileSync(`${copy}-wal`, `${dbPath}-wal`);
    } finally {
      writer.close();
    }
  });
}

/** Commits `sql`, checkpoints it into the database, and leaves the checkpointed WAL with no `-shm`. */
export function commitAndCheckpointWithoutShm(dbPath: string, sql: string): void {
  const writer = new DatabaseSync(dbPath);
  let wal: Buffer;
  try {
    writer.exec('PRAGMA wal_autocheckpoint = 0');
    writer.exec(sql);
    writer.exec('PRAGMA wal_checkpoint(PASSIVE)');
    wal = readFileSync(`${dbPath}-wal`);
  } finally {
    writer.close();
  }
  writeFileSync(`${dbPath}-wal`, wal);
}
