import type { DatabaseSync } from 'node:sqlite';

export const ROW_FLOOR_KEY = 'cutover.rowFloor';

export function raiseRowFloorInConnection(db: DatabaseSync, floor: number): void {
  db.prepare(`INSERT INTO config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = CAST(max(CAST(config.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`)
    .run(ROW_FLOOR_KEY, String(floor));
}
