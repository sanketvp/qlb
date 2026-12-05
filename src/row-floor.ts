import type { DatabaseSync } from 'node:sqlite';

export const ROW_FLOOR_KEY = 'cutover.rowFloor';

const ROW_FLOOR_SQL = `COALESCE((SELECT CAST(value AS INTEGER) FROM config WHERE key = '${ROW_FLOOR_KEY}'
  AND value GLOB '[0-9]*' AND value NOT GLOB '*[^0-9]*' AND CAST(value AS INTEGER) <= ${Number.MAX_SAFE_INTEGER}), 0)`;

export const ROW_FLOOR_TS_SQL = `max(?, ${ROW_FLOOR_SQL})`;

export function raiseRowFloorInConnection(db: DatabaseSync, floor: number): void {
  db.prepare(`INSERT INTO config (key, value) VALUES ('${ROW_FLOOR_KEY}', CAST(max(CAST(? AS INTEGER), ${ROW_FLOOR_SQL}) AS TEXT))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(floor));
}
