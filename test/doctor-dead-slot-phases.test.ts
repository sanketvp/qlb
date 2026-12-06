import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { claudeSlotsCheck } from '../src/checks/claude-slots';
import { LIFECYCLE_STATES } from '../src/checks/lifecycle-phase';
import { defaultConfig } from '../src/config';
import { doctorQlb } from '../src/diagnostics';
import { MockKeychain } from '../src/keychain';
import { openStore } from '../src/store';

const NOW = Date.UTC(2026, 0, 1);
const DEAD = 'zq-struck';
const RELOGIN = 'log in to Claude Code as each account and run qlb claude add --replace <id>; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command';
const APPLICABLE = new Set(['cutting-over', 'cutover', 'retired']);

function store(state: string | null, slots: Array<{ id: string; dead: number; archivedAt?: number }>): string {
  const home = mkdtempSync(join(tmpdir(), 'qlb-dead-slot-phase-'));
  const dbPath = defaultConfig(home).dbPath;
  openStore(dbPath).close();
  const db = new DatabaseSync(dbPath);
  try {
    if (state !== null) {
      db.prepare('INSERT INTO lifecycle (state, began_at, undo_began_at) VALUES (?, ?, ?)')
        .run(state, NOW, state === 'undoing' || state === 'rolled-back' ? NOW : null);
    }
    for (const { id, dead, archivedAt } of slots) {
      db.prepare(`INSERT INTO claude_slots (account_id, config_json, dead, dead_reason, added_at, archived_at)
        VALUES (?, '{}', ?, ?, ?, ?)`).run(id, dead, dead ? 'invalid_grant' : null, NOW, archivedAt ?? null);
    }
  } finally {
    db.close();
  }
  return home;
}

async function doctor(home: string) {
  const previous = { mode: process.env.QLB_TEST_MODE, home: process.env.QLB_HOME, claude: process.env.CLAUDE_CONFIG_DIR };
  process.env.QLB_TEST_MODE = '1';
  process.env.QLB_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  try {
    return await doctorQlb(defaultConfig(home), {
      command: () => '',
      hostCommand: () => '',
      hostPlatform: 'linux',
      hostShell: undefined,
      hostShellExists: () => false,
      keychain: new MockKeychain(),
      now: () => NOW,
      piProcessList: () => '',
      cswapProcesses: () => [],
      cswapAgentStatus: () => 'not-loaded',
    });
  } finally {
    for (const [key, value] of [['QLB_TEST_MODE', previous.mode], ['QLB_HOME', previous.home], ['CLAUDE_CONFIG_DIR', previous.claude]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const PHASES: Array<{ label: string; state: string | null }> = [
  { label: 'pre-cutover (no lifecycle row)', state: null },
  ...LIFECYCLE_STATES.map((state) => ({ label: state, state })),
];

describe('doctor names a struck-dead Claude slot in every lifecycle phase (Q4)', () => {
  for (const { label, state } of PHASES) {
    it(`${label}: one FAIL row names the dead slot and the re-login step`, async () => {
      const report = await doctor(store(state, [{ id: DEAD, dead: 1 }, { id: 'zq-live', dead: 0 }]));
      const failing = report.checks.filter((row) => row.level === 'FAIL' && JSON.stringify(row.message).includes(DEAD));
      assert.deepEqual(failing.map((row) => row.name), ['claude:slots'], JSON.stringify(failing));
      assert.deepEqual(report.checks.find((row) => row.name === 'claude:slots'), {
        name: 'claude:slots', level: 'FAIL',
        message: `1 dead Claude slot(s) require re-login: ${DEAD}; ${RELOGIN}`,
        detail: [{ accountId: DEAD, reason: 'invalid_grant' }],
      });
    });

    it(`${label}: no live dead slot leaves claude:slots as before`, async () => {
      const report = await doctor(store(state, [{ id: 'zq-archived', dead: 1, archivedAt: NOW }, { id: 'zq-live', dead: 0 }]));
      const phase = state ?? 'pre-cutover';
      assert.deepEqual(report.checks.find((row) => row.name === 'claude:slots'), APPLICABLE.has(phase)
        ? { name: 'claude:slots', level: 'PASS', message: 'no dead Claude slots' }
        : { name: 'claude:slots', level: 'N/A', message: `not applicable in phase=${phase}` });
    });
  }

  it('lists every dead slot in one row', () => {
    const dbPath = defaultConfig(store('undoing', [{ id: 'zq-b', dead: 1 }, { id: 'zq-a', dead: 1 }])).dbPath;
    assert.equal(claudeSlotsCheck(dbPath, 'undoing').message, `2 dead Claude slot(s) require re-login: zq-a, zq-b; ${RELOGIN}`);
  });

  it('fails a dead slot under an unrecognised lifecycle state and keeps the WARN without one', () => {
    const dead = defaultConfig(store('cutvoer', [{ id: DEAD, dead: 1 }])).dbPath;
    assert.equal(claudeSlotsCheck(dead, 'cutvoer').level, 'FAIL');
    const clean = defaultConfig(store('cutvoer', [])).dbPath;
    assert.deepEqual(claudeSlotsCheck(clean, 'cutvoer'), { name: 'claude:slots', level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' });
  });

  it('keeps the phase-gated row when an older store cannot answer the dead-slot query', () => {
    const dbPath = defaultConfig(store(null, [{ id: 'zq-live', dead: 0 }])).dbPath;
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('ALTER TABLE claude_slots DROP COLUMN archived_at');
    } finally {
      db.close();
    }
    assert.deepEqual(claudeSlotsCheck(dbPath, 'undoing'), { name: 'claude:slots', level: 'N/A', message: 'not applicable in phase=undoing' });
    assert.deepEqual(claudeSlotsCheck(dbPath, 'cutvoer'), { name: 'claude:slots', level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' });
    assert.equal(claudeSlotsCheck(dbPath, 'cutover').code, 'check-threw');
  });

  it('keeps the WARN when the lifecycle phase could not be read', () => {
    const dbPath = defaultConfig(store(null, [{ id: DEAD, dead: 1 }])).dbPath;
    assert.deepEqual(claudeSlotsCheck(dbPath, 'unknown'), {
      name: 'claude:slots', level: 'WARN', message: 'lifecycle phase unavailable; Claude slots cannot be evaluated',
    });
  });
});
