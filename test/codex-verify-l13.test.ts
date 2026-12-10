import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { codexFirstSwitchCheck, codexFirstSwitchDoctorCheck } from '../src/checks/codex-first-switch';
import { LIFECYCLE_STATES, type LifecycleState } from '../src/checks/lifecycle-phase';
import { codexFingerprint, type CodexAuthDocument } from '../src/codex-auth';
import { CODEX_SWITCH_COMMAND_ENABLED } from '../src/codex-flag';
import { applyL13Step, readL13Launch, readL13StatusFacts, recordL13Launch } from '../src/codex-l13-store';
import * as codexSessions from '../src/codex-sessions';
import {
  codexHomeIdentity, installedCodexBinary, recordedLiveness, sightProcess, type CodexPaneLaunch, type CodexProcess, type CodexProcessFacts, type PsRunner,
} from '../src/codex-sessions';
import { importActiveCodexSlot } from '../src/codex-slots';
import { withCodexSwitchLocks } from '../src/codex-switch';
import { writeCodexSwitchJournal, type CodexSwitchJournal } from '../src/codex-switch-journal';
import { runCodexAddCommand } from '../src/commands/codex-add';
import { createCodexVerifyL13Command, l13Procedure, type VerifyL13Deps } from '../src/commands/codex-verify-l13';
import { defaultConfig } from '../src/config';
import { platformKeychain } from '../src/keychain';
import type { PidProbe } from '../src/process-sighting';
import { resolveCommand, type CommandContext } from '../src/registry';
import { openStore, openStoreConnection } from '../src/store';
import { fakeProcRoot, procIdentity, provenReader, type FakeProc } from '../test-support/fake-proc';

const NOW = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const RECEIPT_MESSAGE = 'automatic Codex switching stays off: this build cannot record the C9 receipt (D33 none); manual switching needs no receipt';
const DARK = { name: 'codex:first-switch', level: 'INFO', message: 'Codex switching is off (dark); no first-switch receipt needed yet' };

function fixture(state: LifecycleState, cutoverAt: number | null = null): { home: string; dbPath: string } {
  const home = mkdtempSync(join(tmpdir(), 'qlb-codex-verify-l13-'));
  const dbPath = join(home, 'qlb.db');
  openStore(dbPath).close();
  const db = openStoreConnection(dbPath);
  try {
    db.prepare('INSERT INTO lifecycle (state, began_at, cutover_at) VALUES (?, ?, ?)').run(state, NOW, cutoverAt);
  } finally {
    db.close();
  }
  return { home, dbPath };
}

function check(state: LifecycleState, cutoverAt: number | null = null) {
  const subject = fixture(state, cutoverAt);
  return {
    ...subject,
    result: codexFirstSwitchCheck(subject.dbPath, { available: true, phase: state }, NOW),
  };
}

function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('QLB_') || key.startsWith('HERMES_') || key.startsWith('PI_')) delete env[key];
  }
  return {
    ...env,
    HOME: home,
    QLB_HOME: home,
    QLB_TEST_MODE: '1',
    HERMES_HOME: join(home, '.hermes'),
    QLB_ANTHROPIC_POOL_PATH: join(home, 'missing-anthropic-pool.json'),
    QLB_PI_AUTH_JSON_PATH: join(home, 'missing-pi-auth.json'),
    QLB_CODEX_AUTH_JSON_PATH: join(home, 'missing-codex-auth.json'),
    QLB_KIMI_CREDENTIALS_FILE: join(home, 'missing-kimi-credentials.md'),
    QLB_OPENROUTER_KEYCHAIN_SERVICE: 'qlb-test-codex-first-switch-missing-openrouter',
    QLB_DB_PATH: join(home, '.qlb', 'qlb.db'),
    QLB_PLUGINS_DIR: join(home, '.qlb', 'plugins'),
    QLB_PROXY_INFO_PATH: join(home, '.qlb', 'proxy.json'),
    QLB_CLAUDE_CODE_CREDENTIALS_PATH: join(home, '.claude', 'missing-credentials'),
    QLB_CSWAP_SEQUENCE_PATH: join(home, '.claude-swap-backup', 'missing-sequence.json'),
    QLB_CSWAP_USAGE_PATH: join(home, '.claude-swap-backup', 'cache', 'missing-usage.json'),
    QLB_CONFIG_PATH: join(home, '.qlb', 'config.json'),
    QLB_HERMES_PLUGIN_STATUS: join(home, '.qlb', 'hermes-plugin.json'),
    QLB_PI_PACKAGE_ROOT: join(home, 'missing-pi-package'),
  };
}

describe('C6b-4 codex:first-switch', () => {
  it('codex:first-switch is N/A in pre-cutover', () => {
    const subject = check('pre-cutover');
    try {
      assert.deepEqual(subject.result, {
        name: 'codex:first-switch', level: 'N/A', message: 'not applicable in phase=pre-cutover',
      });
    } finally {
      rmSync(subject.home, { recursive: true, force: true });
    }
  });

  it('codex:first-switch is INFO in cutting-over', () => {
    const subject = check('cutting-over');
    try {
      assert.deepEqual(subject.result, { name: 'codex:first-switch', level: 'INFO', message: RECEIPT_MESSAGE });
    } finally {
      rmSync(subject.home, { recursive: true, force: true });
    }
  });

  it('codex:first-switch is INFO within 3 days of cutover_at without the receipt', () => {
    const subject = check('cutover', NOW - (3 * DAY_MS));
    try {
      assert.deepEqual(subject.result, { name: 'codex:first-switch', level: 'INFO', message: RECEIPT_MESSAGE });
    } finally {
      rmSync(subject.home, { recursive: true, force: true });
    }
  });

  it('codex:first-switch is WARN 4 days after cutover_at without the receipt', () => {
    const subject = check('cutover', NOW - (4 * DAY_MS));
    try {
      assert.deepEqual(subject.result, { name: 'codex:first-switch', level: 'WARN', code: 'receipt-overdue', message: `${RECEIPT_MESSAGE} — overdue` });
    } finally {
      rmSync(subject.home, { recursive: true, force: true });
    }
  });

  it('codex:first-switch is PASS for valid C9 receipt timestamps, including the Date boundary', () => {
    for (const timestamp of [NOW - DAY_MS, 8_640_000_000_000_000]) {
      const subject = check('cutover', NOW - (4 * DAY_MS));
      try {
        const db = openStoreConnection(subject.dbPath);
        try {
          db.prepare("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?)").run(String(timestamp));
        } finally {
          db.close();
        }
        assert.deepEqual(codexFirstSwitchCheck(subject.dbPath, { available: true, phase: 'cutover' }, NOW), {
          name: 'codex:first-switch', level: 'PASS', message: `C9 receipt recorded at ${new Date(timestamp).toISOString()}`,
        });
      } finally {
        rmSync(subject.home, { recursive: true, force: true });
      }
    }
  });

  it('codex:first-switch warns for invalid persisted C9 receipts without throwing', () => {
    for (const value of ['', 'abc', '8640000000000001']) {
      const subject = check('cutover', NOW - (4 * DAY_MS));
      try {
        const db = openStoreConnection(subject.dbPath);
        try {
          db.prepare("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?)").run(value);
        } finally {
          db.close();
        }
        assert.deepEqual(codexFirstSwitchCheck(subject.dbPath, { available: true, phase: 'cutover' }, NOW), {
          name: 'codex:first-switch', level: 'WARN', code: 'receipt-invalid', message: 'C9 receipt invalid',
        });
      } finally {
        rmSync(subject.home, { recursive: true, force: true });
      }
    }
  });

  it('codex:first-switch does not echo an unsafe unknown lifecycle phase', () => {
    assert.deepEqual(codexFirstSwitchCheck('unused.db', {
      available: true, phase: 'bad\nphase',
    }, NOW), {
      name: 'codex:first-switch', level: 'N/A', message: 'not applicable in phase=unknown',
    });
  });

  it('codex:first-switch is PASS in retired', () => {
    const subject = check('retired');
    try {
      assert.deepEqual(subject.result, {
        name: 'codex:first-switch', level: 'PASS', message: 'retire refuses codex-l13-missing',
      });
    } finally {
      rmSync(subject.home, { recursive: true, force: true });
    }
  });

  it('codex:first-switch is WARN when the lifecycle phase is unavailable', () => {
    assert.deepEqual(codexFirstSwitchCheck('unused.db', {
      available: false, phase: 'unknown', reason: 'fixture unavailable',
    }, NOW), {
      name: 'codex:first-switch', level: 'WARN', code: 'phase-unavailable', message: 'lifecycle phase unavailable',
    });
  });

  it('doctor --list-checks lists codex:first-switch', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-verify-l13-cli-'));
    try {
      const output = execFileSync(process.execPath, [join(__dirname, '..', 'src', 'cli.js'), 'doctor', '--list-checks', '--json'], {
        encoding: 'utf8',
        env: isolatedEnv(home),
      });
      assert.ok((JSON.parse(output) as string[]).includes('codex:first-switch'));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('doctor emits the codex:first-switch row the shipped flag selects for an overdue cutover', () => {
    const home = mkdtempSync(join(tmpdir(), 'qlb-codex-verify-l13-doctor-'));
    try {
      const dbPath = join(home, '.qlb', 'qlb.db');
      mkdirSync(join(home, '.qlb'), { recursive: true });
      openStore(dbPath).close();
      const db = openStoreConnection(dbPath);
      try {
        db.prepare('INSERT INTO lifecycle (state, began_at, cutover_at) VALUES (?, ?, ?)').run('cutover', Date.now() - 5 * DAY_MS, Date.now() - 4 * DAY_MS);
      } finally {
        db.close();
      }
      const result = spawnSync(process.execPath, [join(__dirname, '..', 'src', 'cli.js'), 'doctor', '--json'], {
        encoding: 'utf8', env: isolatedEnv(home),
      });
      assert.ok(result.status === 0 || result.status === 1, result.stderr);
      const checks = (JSON.parse(result.stdout) as { checks: Array<{ name: string; level: string; message: string }> }).checks;
      assert.deepEqual(checks.find((entry) => entry.name === 'lifecycle:phase')?.message, 'phase=cutover');
      assert.deepEqual(
        checks.find((entry) => entry.name === 'codex:first-switch'),
        CODEX_SWITCH_COMMAND_ENABLED
          ? { name: 'codex:first-switch', level: 'WARN', code: 'receipt-overdue', message: `${RECEIPT_MESSAGE} — overdue` }
          : DARK,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

});

describe('H13 codex:first-switch in doctor while Codex switching is dark', () => {
  it('reports the dark INFO row in every lifecycle phase and never names verify-l13', () => {
    for (const state of LIFECYCLE_STATES) {
      const subject = fixture(state, NOW - 4 * DAY_MS);
      try {
        const result = codexFirstSwitchDoctorCheck(subject.dbPath, { available: true, phase: state }, NOW, false);
        assert.deepEqual(result, DARK, state);
        assert.doesNotMatch(result.message, /verify-l13/);
      } finally {
        rmSync(subject.home, { recursive: true, force: true });
      }
    }
    assert.deepEqual(codexFirstSwitchDoctorCheck('unused.db', { available: false, phase: 'unknown', reason: 'fixture' }, NOW, false), DARK);
  });

  it('no doctor row names a verify-l13 mode this build refuses not-implemented', async () => {
    const rows: Array<{ level: string; code?: string; message: string }> = [];
    for (const flag of [false, true]) {
      rows.push(codexFirstSwitchDoctorCheck('unused.db', { available: false, phase: 'unknown', reason: 'fixture' }, NOW, flag));
      for (const state of LIFECYCLE_STATES) {
        for (const cutoverAt of [null, NOW - DAY_MS, NOW - 4 * DAY_MS]) {
          for (const receipt of [null, String(NOW - DAY_MS), 'not-a-time']) {
            const subject = fixture(state, cutoverAt);
            try {
              if (receipt !== null) {
                const db = openStoreConnection(subject.dbPath);
                try { db.prepare("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?)").run(receipt); } finally { db.close(); }
              }
              rows.push(codexFirstSwitchDoctorCheck(subject.dbPath, { available: true, phase: state }, NOW, flag));
            } finally {
              rmSync(subject.home, { recursive: true, force: true });
            }
          }
        }
      }
    }
    for (const state of LIFECYCLE_STATES) {
      const home = mkdtempSync(join(tmpdir(), 'qlb-codex-verify-l13-rows-'));
      try {
        const dbPath = join(home, '.qlb', 'qlb.db');
        mkdirSync(join(home, '.qlb'), { recursive: true });
        openStore(dbPath).close();
        const db = openStoreConnection(dbPath);
        try {
          db.prepare('INSERT INTO lifecycle (state, began_at, cutover_at) VALUES (?, ?, ?)').run(state, Date.now() - 5 * DAY_MS, Date.now() - 4 * DAY_MS);
        } finally {
          db.close();
        }
        const result = spawnSync(process.execPath, [join(__dirname, '..', 'src', 'cli.js'), 'doctor', '--json'], { encoding: 'utf8', env: isolatedEnv(home) });
        assert.ok(result.status === 0 || result.status === 1, result.stderr);
        rows.push(...(JSON.parse(result.stdout) as { checks: Array<{ level: string; code?: string; message: string }> }).checks);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
    assert.ok(rows.some((row) => row.level === 'WARN' && row.code === 'receipt-overdue'), 'the matrix reaches receipt-overdue');
    assert.ok(rows.some((row) => row.level === 'INFO' && row.message !== DARK.message), 'the matrix reaches the flag-on INFO row');
    const modes = new Set(rows.flatMap((row) => [...row.message.matchAll(/verify-l13 --([a-z-]+)/g)].map((match) => match[1]!)));
    for (const mode of modes) {
      await withRig(async (r) => {
        await r.run([`--${mode}`], { flagEnabled: false });
        assert.ok(!stderrOf(r).includes('refused: not-implemented'), `a doctor row names qlb codex verify-l13 --${mode}, which refuses: ${stderrOf(r)}`);
      });
    }
  });

  it('keeps the overdue WARN once the flag is on and the receipt is missing', () => {
    const subject = fixture('cutover', NOW - 4 * DAY_MS);
    try {
      assert.deepEqual(codexFirstSwitchDoctorCheck(subject.dbPath, { available: true, phase: 'cutover' }, NOW, true), {
        name: 'codex:first-switch', level: 'WARN', code: 'receipt-overdue', message: `${RECEIPT_MESSAGE} — overdue`,
      });
    } finally {
      rmSync(subject.home, { recursive: true, force: true });
    }
  });

  it('passes once the flag is on and the receipt is recorded', () => {
    const subject = fixture('cutover', NOW - 4 * DAY_MS);
    try {
      const db = openStoreConnection(subject.dbPath);
      try {
        db.prepare("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?)").run(String(NOW - DAY_MS));
      } finally {
        db.close();
      }
      assert.deepEqual(codexFirstSwitchDoctorCheck(subject.dbPath, { available: true, phase: 'cutover' }, NOW, true), {
        name: 'codex:first-switch', level: 'PASS', message: `C9 receipt recorded at ${new Date(NOW - DAY_MS).toISOString()}`,
      });
    } finally {
      rmSync(subject.home, { recursive: true, force: true });
    }
  });
});

const MIN = 60_000;
const T = Date.parse('2031-03-05T12:00:00.000Z');
const A = 'user-a:account-a';
const B = 'user-b:account-b';
const CODEX_BIN = '/fixture/codex/bin/codex';
const PANE = 4242;
/** The `qlb codex verify-l13 --launch` process that started pane 1 and still waits on it. */
const QLB_PARENT = 4141;

function unsignedJwt(payload: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
}

interface DocTimes { exp?: number; iat?: number; lastRefresh?: string | null; refresh?: string }

function codexDoc(user: string, account: string, times: DocTimes = {}): CodexAuthDocument {
  const exp = times.exp ?? T + 30 * MIN;
  return {
    tokens: {
      id_token: unsignedJwt({ 'https://api.openai.com/auth': { chatgpt_user_id: user, chatgpt_account_id: account } }),
      access_token: unsignedJwt({ exp: Math.floor(exp / 1_000), iat: Math.floor((times.iat ?? exp - 60 * MIN) / 1_000) }),
      refresh_token: times.refresh ?? `fixture-refresh-${user}`,
      account_id: account,
    },
    ...(times.lastRefresh === null ? {} : { last_refresh: times.lastRefresh ?? new Date(T - 30 * MIN).toISOString() }),
  };
}

/** A `ps` lookup that failed for a reason other than an absent pid, such as a fork that hit its process limit. */
const psFailure = (): Error => Object.assign(new Error('ps: fork: Resource temporarily unavailable'), { code: 'EAGAIN' });
/** `ps -p` exits 1 for a pid it is refused, too, not only for an absent one (Kimi P1 on #616). */
const psRefused = (): Error => Object.assign(new Error('ps: permission denied'), { code: 1 });

function lstartOf(ms: number): string {
  const [weekday, day, month, year, time] = new Date(ms).toUTCString().replace(',', '').split(' ');
  return `${weekday} ${month} ${Number(day)} ${time} ${year}`;
}

interface Rig {
  dbPath: string;
  codexHome: string;
  authPath: string;
  piPath: string;
  journalDir: string;
  ctx: CommandContext;
  out: string[];
  err: string[];
  panes: CodexProcess[];
  facts: Map<number, CodexProcessFacts>;
  clock: { now: number };
  ids: string[];
  aDoc: CodexAuthDocument;
  root: string;
  /** The launch row the rig seeds for pane 1, as `--launch` would have recorded it. */
  launch: CodexPaneLaunch;
  /** Processes `ps` knows that are not Codex, such as the `qlb` that launched pane 1. */
  supervisors: Array<{ pid: number; lstart: string }>;
  /** What `ps -p <pid> -o stat=,lstart=` answers instead of `S` and the start time: another state (`Z`), or a failure. */
  ps: Map<number, string | Error>;
  setLaunch(launch: CodexPaneLaunch | null): void;
  launchRow(): CodexPaneLaunch | null;
  run(args: string[], overrides?: Partial<VerifyL13Deps>): Promise<number>;
  sql(statement: string, ...params: Array<string | number | null>): void;
  config(key: string): string | null;
  l13Keys(): Record<string, string | null>;
  close(): void;
}

function rig(at = T): Rig {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qlb-verify-l13-cx7-')));
  const home = join(root, 'home');
  const qlbHome = join(root, 'qlb');
  const codexHome = join(root, 'codex');
  for (const dir of [home, qlbHome, codexHome]) mkdirSync(dir, { recursive: true });
  const authPath = join(codexHome, 'auth.json');
  const piPath = join(home, 'pi-auth.json');
  const journalDir = join(qlbHome, 'journal');
  mkdirSync(journalDir);
  const config = { ...defaultConfig(home), dbPath: join(qlbHome, 'qlb.db'), codexAuthJsonPath: authPath, piAuthJsonPath: piPath };
  const out: string[] = [];
  const err: string[] = [];
  const variables = { QLB_TEST_MODE: '1', HOME: home, QLB_HOME: qlbHome };
  const ctx: CommandContext = {
    stdout: (line) => out.push(line), stderr: (line) => err.push(line), env: variables, config, loadConfig: () => config, home,
    registerSecret: () => {}, deliverSecret: () => {}, knownSecrets: () => [],
  };
  const store = openStore(config.dbPath);
  const times = { exp: at + 30 * MIN, lastRefresh: new Date(at - 30 * MIN).toISOString() };
  const aDoc = codexDoc('user-a', 'account-a', times);
  const bDoc = codexDoc('user-b', 'account-b', times);
  try {
    importActiveCodexSlot(bDoc, { store, keychain: platformKeychain, now: () => at - 180 * MIN });
    importActiveCodexSlot(aDoc, { store, keychain: platformKeychain, now: () => at - 20 * MIN });
    store.setActiveLogin('openai-codex', A, 'import', at - 20 * MIN);
    store.recordCodexObservation({ identity: A, lineageFp: codexFingerprint(aDoc), by: 'qlb-switch', now: at - 20 * MIN });
  } finally {
    store.close();
  }
  const sql = (statement: string, ...params: Array<string | number | null>): void => {
    const db = openStoreConnection(config.dbPath);
    try { db.prepare(statement).run(...params); } finally { db.close(); }
  };
  sql('INSERT INTO lifecycle (state, began_at, cutover_at) VALUES (?, ?, ?)', 'cutover', at - DAY_MS, at - DAY_MS);
  writeFileSync(authPath, JSON.stringify(aDoc));
  const panes: CodexProcess[] = [{ pid: PANE, lstart: lstartOf(at - 10 * MIN), host: 'codex' }];
  const facts = new Map<number, CodexProcessFacts>([[PANE, { exe: CODEX_BIN, args: ['--no-daemon'] }]]);
  const supervisors = [{ pid: QLB_PARENT, lstart: lstartOf(at - 11 * MIN) }];
  const launch: CodexPaneLaunch = {
    pid: PANE, lstart: panes[0]!.lstart, exe: CODEX_BIN, codexHome, homeId: codexHomeIdentity(codexHome)!,
    parentPid: QLB_PARENT, parentLstart: supervisors[0]!.lstart, launchedAt: at - 10 * MIN, endedAt: null,
  };
  const ps = new Map<number, string | Error>();
  const runPs: PsRunner = async (_command, args) => {
    const pid = Number(args[1]);
    const answer = ps.get(pid);
    if (answer instanceof Error) throw answer;
    const known = [...panes, ...supervisors].find((process) => process.pid === pid);
    if (known === undefined) throw Object.assign(new Error('ps: no such process'), { code: 1 });
    return `${answer ?? 'S'}    ${known.lstart}\n`;
  };
  // Signal 0 in the same pretend process table: a pid is absent once neither list holds it.
  const probePid: PidProbe = (pid) => [...panes, ...supervisors].some((process) => process.pid === pid) ? 'present' : 'absent';
  const setLaunch = (row: CodexPaneLaunch | null): void => {
    if (row === null) sql("DELETE FROM config WHERE key = 'codex.l13Launch'");
    else recordL13Launch(config.dbPath, () => {}, row);
  };
  setLaunch(launch);
  const clock = { now: at };
  const ids = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)];
  const readConfig = (key: string): string | null => {
    const db = openStoreConnection(config.dbPath, true);
    try { return (db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null; } finally { db.close(); }
  };
  return {
    root, dbPath: config.dbPath, codexHome, authPath, piPath, journalDir, ctx, out, err, panes, facts, clock, ids, aDoc, sql, launch, setLaunch, supervisors, ps,
    config: readConfig,
    launchRow: () => {
      const db = openStoreConnection(config.dbPath, true);
      try { return readL13Launch(db); } finally { db.close(); }
    },
    l13Keys: () => {
      const db = openStoreConnection(config.dbPath, true);
      try {
        return Object.fromEntries((db.prepare("SELECT key, value FROM config WHERE key LIKE 'codex.l13.%' OR key = 'codex.l13VerifiedAt' ORDER BY key").all() as Array<{ key: string; value: string | null }>)
          .map(({ key, value }) => [key, value]));
      } finally { db.close(); }
    },
    run: async (args, overrides = {}) => createCodexVerifyL13Command({
      now: () => clock.now,
      flagEnabled: true,
      newAttemptId: () => ids.shift() ?? randomBytes(16).toString('hex'),
      journalDir,
      listProcesses: async () => panes,
      processesUnread: () => null,
      sightProcess: (pid) => sightProcess(pid, { source: 'ps', runPs, probePid }),
      liveness: (recorded) => recordedLiveness(recorded, { source: 'ps', runPs, probePid }),
      inspectProcess: async (pid) => facts.get(pid) ?? { exe: null, args: null },
      codexBinary: CODEX_BIN,
      withLock: (dbPath, fn) => withCodexSwitchLocks({ dbPath, authLockOptions: { env: variables } }, fn),
      ...overrides,
    }).execute!(args, ctx),
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function withRig(body: (r: Rig) => Promise<void>, at = T): Promise<void> {
  const r = rig(at);
  try { await body(r); } finally { r.close(); }
}

function switchRow(r: Rig, row: { ts: number; from: string; to: string; outcome: string; trigger?: string; publishedAt?: number | null; committedAt?: number | null }): number {
  const db = openStoreConnection(r.dbPath);
  try {
    return Number(db.prepare(`INSERT INTO switch_log (ts, provider, from_account, to_account, trigger, outcome, published_at, committed_at)
      VALUES (?, 'openai-codex', ?, ?, ?, ?, ?, ?)`).run(row.ts, row.from, row.to, row.trigger ?? 'manual', row.outcome,
      row.publishedAt ?? null, row.committedAt ?? null).lastInsertRowid);
  } finally { db.close(); }
}

function journal(from: string, to: string): CodexSwitchJournal {
  return {
    v: 2, attemptId: 'fixture-switch', from, to,
    target: { identity: { chatgpt_user_id: 'user-b', account_id: 'account-b' }, fingerprint: 'sha256:fixture' },
    adoptingTarget: [], trigger: 'manual', decision: null, openSessions: [],
    outgoing: { sha256: 'fixture', inode: 1 }, publishedAt: T, owner: { pid: process.pid, lstart: lstartOf(T), state: 'active' },
  };
}

async function begunAndSwitched(r: Rig): Promise<void> {
  assert.equal(await r.run(['--begin']), 0, r.err.join('\n'));
  switchRow(r, { ts: T + MIN, from: A, to: B, outcome: 'ok', publishedAt: T + MIN, committedAt: T + MIN + 500 });
}

const stderrOf = (r: Rig): string => r.err.join('\n');

const nullFence = (r: Rig): void => r.sql("INSERT INTO config (key, value) VALUES ('codex.recoveryFence', NULL)");

async function statusJson(r: Rig): Promise<Record<string, any>> {
  r.out.length = 0;
  assert.equal(await r.run(['--status', '--json']), 0, stderrOf(r));
  return JSON.parse(r.out.at(-1)!) as Record<string, any>;
}

const replaceHome = (r: Rig): void => {
  renameSync(r.codexHome, `${r.codexHome}.old`);
  mkdirSync(r.codexHome);
  writeFileSync(r.authPath, JSON.stringify(r.aDoc));
};

describe('CX7 qlb codex verify-l13 --begin', () => {
  it('--begin refuses flag-off', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin'], { flagEnabled: false }), 3);
    assert.match(stderrOf(r), /refused: flag-off/);
    assert.deepEqual(r.l13Keys(), {});
  }));

  it('--begin refuses flag-off before it opens the store', async () => withRig(async (r) => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${r.dbPath}${suffix}`, { force: true });
    assert.equal(await r.run(['--begin'], { flagEnabled: false }), 3);
    assert.match(stderrOf(r), /refused: flag-off/);
    assert.equal(existsSync(r.dbPath), false);
  }));

  it('--begin writes and prints nothing when the switch lock is lost before commit', async () => withRig(async (r) => {
    const lost = new Error('codex switch lock lost');
    await assert.rejects(r.run(['--begin'], { withLock: (_dbPath, fn) => fn(() => { throw lost; }) }), lost);
    assert.deepEqual(r.l13Keys(), {});
    assert.deepEqual([...r.out, ...r.err], []);
  }));

  it('--begin with the shipped flag refuses flag-off and writes nothing', async () => withRig(async (r) => {
    if (CODEX_SWITCH_COMMAND_ENABLED) return;
    assert.equal(await createCodexVerifyL13Command().execute!(['--begin'], r.ctx), 3);
    assert.match(stderrOf(r), /refused: flag-off/);
    assert.deepEqual(r.l13Keys(), {});
  }));

  it('--begin refuses a set or unknown latch', async () => {
    await withRig(async (r) => {
      r.sql("INSERT INTO codex_stage_events (kind, recorded_at, lifecycle_id, build_stamp, flag_enabled, evidence) VALUES ('latch-set', ?, 1, 'build', 1, 'relogin_events:1')", T - MIN);
      assert.equal(await r.run(['--begin']), 3);
      assert.match(stderrOf(r), /refused: stop-latched/);
    });
    await withRig(async (r) => {
      r.sql("INSERT INTO codex_stage_events (kind, recorded_at) VALUES ('from-a-newer-build', ?)", T - MIN);
      assert.equal(await r.run(['--begin']), 3);
      assert.match(stderrOf(r), /refused: stop-latched/);
      assert.deepEqual(r.l13Keys(), {});
    });
  });

  it('--begin refuses already-verified and finding-recorded', async () => {
    await withRig(async (r) => {
      r.sql("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?)", String(T - DAY_MS));
      assert.equal(await r.run(['--begin']), 3);
      assert.match(stderrOf(r), /refused: already-verified/);
    });
    await withRig(async (r) => {
      r.sql("INSERT INTO config (key, value) VALUES ('codex.l13.findingCode', 'identity-left-b'), ('codex.l13.findingAt', ?)", String(T - DAY_MS));
      assert.equal(await r.run(['--begin']), 3);
      assert.match(stderrOf(r), /refused: finding-recorded/);
    });
  });

  it('--begin refuses outside the 10–45 min window', async () => {
    for (const exp of [T + 46 * MIN, T + 9 * MIN]) {
      await withRig(async (r) => {
        writeFileSync(r.authPath, JSON.stringify(codexDoc('user-a', 'account-a', { exp })));
        r.sql('UPDATE codex_slots SET fingerprint = ? WHERE account_id = ?', codexFingerprint(codexDoc('user-a', 'account-a', { exp })), A);
        assert.equal(await r.run(['--begin']), 3);
        assert.match(stderrOf(r), /refused: a-window/);
      });
    }
  });

  it('--begin refuses a-not-adopted when the live fingerprint differs from A\'s slot', async () => withRig(async (r) => {
    writeFileSync(r.authPath, JSON.stringify(codexDoc('user-a', 'account-a', { refresh: 'fixture-refresh-other' })));
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: a-not-adopted/);
  }));

  it('--begin refuses watch-open', async () => withRig(async (r) => {
    r.sql("INSERT INTO codex_watch (switch_id, provider, outgoing, target, next_at, until) VALUES (1, 'openai-codex', ?, ?, ?, ?)", B, A, T, T + 5 * MIN);
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: watch-open/);
  }));

  it('--begin refuses a-spend-held and prints the D28 recovery', async () => withRig(async (r) => {
    r.sql('INSERT INTO config (key, value) VALUES (?, ?)', `codex.spend.${A}.${codexFingerprint(r.aDoc)}`, String(T - MIN));
    assert.equal(await r.run(['--begin']), 3);
    assert.ok(stderrOf(r).includes(`refused: a-spend-held; recover with: qlb codex refresh ${A} --force, then qlb codex add --replace ${A}`), stderrOf(r));
  }));

  it('--begin refuses no-a-session', async () => withRig(async (r) => {
    r.panes.length = 0;
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: no-a-session/);
  }));

  it('--begin refuses a-sessions-many when another process may hold A and names its pid', async () => withRig(async (r) => {
    r.panes.push({ pid: 5151, lstart: lstartOf(T - 5 * MIN), host: 'codex' });
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: a-sessions-many \(pids 4242, 5151\)/);
  }));

  it('--begin refuses a-session-stale when the A session started before A\'s newest lineage row', async () => withRig(async (r) => {
    r.sql("INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by) VALUES (?, 'openai-codex', ?, 'sha256:old', ?, 'post', 'qlb-cli')",
      T - 5 * MIN, A, codexFingerprint(r.aDoc));
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: a-session-stale/);
  }));

  it('--begin refuses a-session-stale for an unparseable lstart, and pane-unreadable when that pane is the launched one', async () => withRig(async (r) => {
    r.panes[0] = { pid: PANE, lstart: 'not a start time', host: 'codex' };
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: pane-unreadable$/);
    r.err.length = 0;
    r.setLaunch(null);
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: a-session-stale/);
    assert.deepEqual(r.l13Keys(), {});
  }));

  it('--begin refuses pi-shares-a when Pi\'s grant is in A\'s chain', async () => withRig(async (r) => {
    writeFileSync(r.piPath, JSON.stringify({ 'openai-codex': { access: 'fixture-access', refresh: 'fixture-refresh-user-a', expires: T } }));
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: pi-shares-a/);
  }));

  it('--begin refuses pi-unreadable when Pi\'s auth file does not parse', async () => withRig(async (r) => {
    writeFileSync(r.piPath, '{not json');
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: pi-unreadable/);
  }));

  for (const [name, facts] of [
    ['when pane 1 runs another codex executable', { exe: '/opt/other/bin/codex' }],
    ['when pane 1 was started without --no-daemon', { args: [] }],
    ['when pane 1 has arguments besides --no-daemon', { args: ['explain', '--no-daemon'] }],
  ] as const) {
    it(`--begin refuses a-session-unbound ${name}`, async () => withRig(async (r) => {
      r.facts.set(PANE, { ...r.facts.get(PANE)!, ...facts });
      assert.equal(await r.run(['--begin']), 3);
      assert.match(stderrOf(r), /refused: a-session-unbound/);
      assert.deepEqual(r.l13Keys(), {});
    }));
  }

  for (const [name, change] of [
    ['when QLB did not launch pane 1', (r: Rig) => r.setLaunch(null)],
    ['when the launched child has exited, even while ps still shows its pid and start time', (r: Rig) => r.setLaunch({ ...r.launch, endedAt: T - MIN })],
    ['when pane 1\'s pid was reused by another process', (r: Rig) => { r.panes[0] = { ...r.panes[0]!, lstart: lstartOf(T - 5 * MIN) }; }],
    ['when the launch row names another Codex home', (r: Rig) => r.setLaunch({ ...r.launch, codexHome: join(r.codexHome, 'elsewhere') })],
    ['when the launched Codex home was replaced by another directory', replaceHome],
    ['when the qlb that launched pane 1 is gone, so pane 1 runs unsupervised', (r: Rig) => { r.supervisors.length = 0; }],
    ['when the launching qlb\'s pid now names another process', (r: Rig) => { r.supervisors[0] = { pid: QLB_PARENT, lstart: lstartOf(T - MIN) }; }],
    ['when the qlb that launched pane 1 exited and only its unreaped zombie remains', (r: Rig) => { r.ps.set(QLB_PARENT, 'Z'); }],
    ['when pane 1 exited and only its unreaped zombie remains', (r: Rig) => { r.ps.set(PANE, 'Z'); }],
    ['when QLB now watches another Codex home', (r: Rig) => {
      const moved = `${r.codexHome}-moved`;
      mkdirSync(moved);
      writeFileSync(join(moved, 'auth.json'), JSON.stringify(r.aDoc));
      r.ctx.config.codexAuthJsonPath = join(moved, 'auth.json');
    }],
  ] as const) {
    it(`--begin refuses a-session-unbound ${name}`, async () => withRig(async (r) => {
      change(r);
      assert.equal(await r.run(['--begin']), 3);
      assert.match(stderrOf(r), /refused: a-session-unbound/);
      assert.deepEqual(r.l13Keys(), {});
    }));
  }

  for (const [who, pid, code] of [['the qlb that launched pane 1', QLB_PARENT, 'supervisor-unreadable'], ['pane 1', PANE, 'pane-unreadable']] as const) {
    it(`--begin refuses ${code} and records nothing when ps cannot read ${who}`, async () => withRig(async (r) => {
      r.ps.set(pid, psFailure());
      assert.equal(await r.run(['--begin']), 3);
      assert.match(stderrOf(r), new RegExp(`--begin refused: ${code}$`));
      assert.deepEqual(r.l13Keys(), {});
    }));
  }

  it('--begin records aSession with exe and codexHome and aSessionBinding bound', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin']), 0, stderrOf(r));
    const keys = r.l13Keys();
    assert.equal(keys['codex.l13.attemptId'], 'a'.repeat(32));
    assert.equal(keys['codex.l13.state'], 'begun');
    assert.equal(keys['codex.l13.aSlot'], A);
    assert.equal(keys['codex.l13.aSessionBinding'], 'bound');
    assert.equal(keys['codex.l13.beginAt'], String(T));
    assert.equal(keys['codex.l13.aJwtExp'], String(T + 30 * MIN));
    assert.equal(keys['codex.l13.aGrantAt'], String(T - 20 * MIN));
    assert.equal(keys['codex.l13.aLineageFp'], codexFingerprint(r.aDoc));
    assert.deepEqual(JSON.parse(keys['codex.l13.aSession']!), { pid: PANE, lstart: lstartOf(T - 10 * MIN), exe: CODEX_BIN, codexHome: realpathSync(r.codexHome) });
    assert.deepEqual(r.out, [`C9 attempt ${'a'.repeat(32)} begun: A ${A}, pane 1 pid ${PANE}`]);
  }));

  it('--begin refuses c9-in-progress without --restart', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin']), 0);
    const before = r.l13Keys();
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: c9-in-progress/);
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('--begin --restart closes the open attempt restarted and mints a new id', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin']), 0);
    r.clock.now = T + MIN;
    assert.equal(await r.run(['--begin', '--restart']), 0, stderrOf(r));
    const keys = r.l13Keys();
    assert.equal(keys['codex.l13.attemptId'], 'b'.repeat(32));
    assert.equal(keys['codex.l13.state'], 'begun');
    assert.deepEqual(JSON.parse(keys['codex.l13.closes']!), [{ attemptId: 'a'.repeat(32), class: 'restarted', code: 'restarted', at: T + MIN }]);
    assert.equal(keys['codex.l13.lastClose'], `restarted:restarted:${T + MIN}`);
  }));

  it('--begin refuses a reused attempt id and writes nothing', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin']), 0);
    r.ids.unshift('a'.repeat(32));
    const before = r.l13Keys();
    assert.equal(await r.run(['--begin', '--restart']), 3);
    assert.match(stderrOf(r), /refused: attempt-id-reused/);
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('--begin refuses an id an earlier closed attempt used', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin']), 0);
    r.clock.now = T + MIN;
    assert.equal(await r.run(['--begin', '--restart']), 0);
    r.ids.unshift('a'.repeat(32));
    const before = r.l13Keys();
    assert.equal(await r.run(['--begin', '--restart']), 3);
    assert.match(stderrOf(r), /refused: attempt-id-reused/);
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('--begin --restart closes as a finding when a reverted-by-codex row lies inside I\'', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    switchRow(r, { ts: T + 3 * MIN, from: B, to: A, outcome: 'reverted-by-codex', trigger: 'watch' });
    r.clock.now = T + 4 * MIN;
    assert.equal(await r.run(['--begin', '--restart']), 1);
    assert.equal(r.out.at(-1), 'FINDING reverted-by-codex');
    const keys = r.l13Keys();
    assert.equal(keys['codex.l13.state'], 'closed');
    assert.equal(keys['codex.l13.findingCode'], 'reverted-by-codex');
    assert.equal(keys['codex.l13.findingAt'], String(T + 4 * MIN));
    assert.equal(keys['codex.l13.lastClose'], `finding:reverted-by-codex:${T + 4 * MIN}`);
  }));

  it('--begin --restart with a switch journal present refuses switch-in-flight and closes nothing', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    writeCodexSwitchJournal(journal(B, A), { journalDir: r.journalDir });
    const before = r.l13Keys();
    r.clock.now = T + 4 * MIN;
    assert.equal(await r.run(['--begin', '--restart']), 3);
    assert.match(stderrOf(r), /not ready: switch-in-flight/);
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('--begin refuses fence-set for a present NULL recovery fence row and writes nothing', async () => withRig(async (r) => {
    nullFence(r);
    const before = r.l13Keys();
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: fence-set/);
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('--begin --restart with a present NULL recovery fence row refuses switch-in-flight and closes nothing', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    nullFence(r);
    const before = r.l13Keys();
    r.clock.now = T + 4 * MIN;
    assert.equal(await r.run(['--begin', '--restart']), 3);
    assert.match(stderrOf(r), /not ready: switch-in-flight/);
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('--begin --restart reads the journal after it holds the switch lock', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    r.clock.now = T + 4 * MIN;
    let holding!: () => void;
    const held = new Promise<void>((resolve) => { holding = resolve; });
    const switching = withCodexSwitchLocks({ dbPath: r.dbPath, authLockOptions: { env: r.ctx.env } }, async () => {
      writeCodexSwitchJournal(journal(B, A), { journalDir: r.journalDir });
      holding();
      await new Promise((resolve) => setTimeout(resolve, 300));
      switchRow(r, { ts: T + 3 * MIN, from: B, to: A, outcome: 'reverted-by-codex', trigger: 'watch' });
      rmSync(join(r.journalDir, 'switch-openai-codex.json'));
    });
    await held;
    const restarted = await r.run(['--begin', '--restart']);
    await switching;
    assert.equal(restarted, 1, stderrOf(r));
    assert.equal(r.out.at(-1), 'FINDING reverted-by-codex');
  }));

  it('--begin outside cutover refuses with the lifecycle code', async () => withRig(async (r) => {
    r.sql("UPDATE lifecycle SET state = 'retired'");
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /refused: phase=retired/);
  }));
});

describe('CX7 qlb codex verify-l13 --mark-message', () => {
  it('--mark-message refuses before exp', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    r.clock.now = T + 30 * MIN;
    assert.equal(await r.run(['--mark-message']), 3);
    assert.match(stderrOf(r), /refused: before-exp/);
    assert.equal(r.config('codex.l13.state'), 'begun');
  }));

  it('--mark-message after exp marks the attempt', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    r.clock.now = T + 31 * MIN;
    assert.equal(await r.run(['--mark-message']), 0, stderrOf(r));
    assert.equal(r.config('codex.l13.state'), 'message-marked');
    assert.equal(r.config('codex.l13.messageAfterExpAt'), String(T + 31 * MIN));
    assert.equal(await r.run(['--mark-message']), 3);
    assert.match(stderrOf(r), /refused: already-marked/);
  }));

  it('--mark-message writes and prints nothing when the switch lock is lost before commit', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    r.clock.now = T + 31 * MIN;
    const before = r.l13Keys();
    r.out.length = 0;
    r.err.length = 0;
    const lost = new Error('codex switch lock lost');
    await assert.rejects(r.run(['--mark-message'], { withLock: (_dbPath, fn) => fn(() => { throw lost; }) }), lost);
    assert.deepEqual(r.l13Keys(), before);
    assert.deepEqual([...r.out, ...r.err], []);
  }));

  it('--mark-message with a changed lstart closes a-session-gone', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    r.panes[0] = { pid: PANE, lstart: lstartOf(T + 20 * MIN), host: 'codex' };
    r.clock.now = T + 31 * MIN;
    assert.equal(await r.run(['--mark-message']), 1);
    assert.equal(r.out.at(-1), 'PROOF-GAP a-session-gone');
    assert.equal(r.config('codex.l13.state'), 'closed');
    assert.equal(r.config('codex.l13.lastClose'), `proof-gap:a-session-gone:${T + 31 * MIN}`);
  }));

  for (const [name, change] of [
    ['the launched child has exited, even while ps still shows its pid and start time', (r: Rig) => r.setLaunch({ ...r.launch, endedAt: T + 2 * MIN })],
    ['the launched Codex home was replaced after --begin', replaceHome],
    ['a later launch row names another pane', (r: Rig) => r.setLaunch({ ...r.launch, pid: PANE + 1 })],
    ['the qlb that launched pane 1 is gone', (r: Rig) => { r.supervisors.length = 0; }],
    ['the qlb that launched pane 1 exited and only its unreaped zombie remains', (r: Rig) => { r.ps.set(QLB_PARENT, 'Z'); }],
    ['pane 1 exited and only its unreaped zombie remains', (r: Rig) => { r.ps.set(PANE, 'Z'); }],
    ['pane 1 is gone, even while ps cannot read the qlb that launched it', (r: Rig) => { r.panes.length = 0; r.ps.set(QLB_PARENT, psFailure()); }],
  ] as const) {
    it(`--mark-message closes a-session-gone when ${name}`, async () => withRig(async (r) => {
      await begunAndSwitched(r);
      change(r);
      r.clock.now = T + 31 * MIN;
      assert.equal(await r.run(['--mark-message']), 1);
      assert.equal(r.out.at(-1), 'PROOF-GAP a-session-gone');
      assert.equal(r.config('codex.l13.lastClose'), `proof-gap:a-session-gone:${T + 31 * MIN}`);
    }));
  }

  for (const [who, pid, code] of [['the qlb that launched pane 1', QLB_PARENT, 'supervisor-unreadable'], ['pane 1', PANE, 'pane-unreadable']] as const) {
    for (const [how, failure] of [['fails', psFailure], ['exits 1 while signal 0 still finds the pid', psRefused]] as const) {
      it(`--mark-message refuses ${code}, keeps the attempt open and closes nothing when ps ${how} for ${who}`, async () => withRig(async (r) => {
        await begunAndSwitched(r);
        r.ps.set(pid, failure());
        r.clock.now = T + 31 * MIN;
        const before = r.l13Keys();
        r.out.length = 0;
        assert.equal(await r.run(['--mark-message']), 3);
        assert.match(stderrOf(r), new RegExp(`--mark-message refused: ${code}$`));
        assert.deepEqual(r.out, [], 'no PROOF-GAP');
        assert.deepEqual(r.l13Keys(), before);
        assert.equal((await statusJson(r)).binding, 'unknown');
        r.ps.delete(pid);
        assert.equal(await r.run(['--mark-message']), 0, `${stderrOf(r)} (a retry once ps answers marks the message)`);
        assert.equal(r.config('codex.l13.state'), 'message-marked');
      }));
    }
  }

  it('--mark-message with a present NULL recovery fence row and pane 1 gone refuses switch-in-flight and keeps the attempt', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    nullFence(r);
    r.panes.length = 0;
    r.clock.now = T + 31 * MIN;
    const before = r.l13Keys();
    r.out.length = 0;
    assert.equal(await r.run(['--mark-message']), 3);
    assert.match(stderrOf(r), /not ready: switch-in-flight/);
    assert.deepEqual(r.out, []);
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('--mark-message with a gone session closes as the finding inside I\' first', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    switchRow(r, { ts: T + 3 * MIN, from: B, to: A, outcome: 'reverted-by-codex', trigger: 'watch' });
    r.panes.length = 0;
    r.clock.now = T + 31 * MIN;
    assert.equal(await r.run(['--mark-message']), 1);
    assert.equal(r.out.at(-1), 'FINDING reverted-by-codex');
    assert.equal(r.config('codex.l13.findingCode'), 'reverted-by-codex');
  }));

  it('--mark-message with no attempt refuses no-attempt', async () => withRig(async (r) => {
    assert.equal(await r.run(['--mark-message']), 3);
    assert.match(stderrOf(r), /refused: no-attempt/);
  }));

  it('a write carrying a stale attempt id changes nothing', async () => withRig(async (r) => {
    await begunAndSwitched(r);
    const before = r.l13Keys();
    const reader = openStoreConnection(r.dbPath, true);
    const { stored } = readL13StatusFacts(reader);
    reader.close();
    const open = stored.state.attempt!;
    const stale = { ...stored.state, attempt: { ...open, id: 'f'.repeat(32) } };
    const marked = { ...stale, attempt: { ...open, id: 'f'.repeat(32), phase: 'message-marked' as const, messageAfterExpAt: T + 31 * MIN } };
    const db = openStoreConnection(r.dbPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      assert.equal(applyL13Step(db, stale, marked, null), 'stale');
      db.exec('COMMIT');
    } finally { db.close(); }
    assert.deepEqual(r.l13Keys(), before);
  }));
});

describe('CX7 qlb codex verify-l13 --status', () => {
  it('--status writes nothing', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin']), 0);
    const before = readFileSync(r.dbPath);
    assert.equal(await r.run(['--status']), 0);
    assert.equal(await r.run(['--status', '--json']), 0);
    assert.deepEqual(readFileSync(r.dbPath), before);
  }));

  it('--status refuses no-store and creates no database', async () => withRig(async (r) => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${r.dbPath}${suffix}`, { force: true });
    assert.equal(await r.run(['--status']), 3);
    assert.match(stderrOf(r), /--status refused: no-store/);
    assert.equal(await r.run(['--status', '--json']), 3);
    assert.deepEqual(JSON.parse(r.out.at(-1)!), { ok: false, reason: 'no-store' });
    assert.equal(existsSync(r.dbPath), false);
  }));

  it('an unreadable attempt row refuses --status and --begin with attempt-unreadable and writes nothing', async () => withRig(async (r) => {
    r.sql("INSERT INTO config (key, value) VALUES ('codex.l13.attemptId', 'x'), ('codex.l13.state', 'half-written')");
    const before = r.l13Keys();
    assert.equal(await r.run(['--status']), 3);
    assert.match(stderrOf(r), /--status refused: attempt-unreadable/);
    assert.equal(await r.run(['--begin', '--restart']), 3);
    assert.match(stderrOf(r), /--begin refused: attempt-unreadable/);
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('a malformed receipt row refuses --status and --begin with attempt-unreadable, not as a receipt from 1970', async () => withRig(async (r) => {
    r.sql("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', 'yesterday')");
    assert.equal(await r.run(['--status']), 3);
    assert.match(stderrOf(r), /--status refused: attempt-unreadable/);
    assert.equal(await r.run(['--begin']), 3);
    assert.match(stderrOf(r), /--begin refused: attempt-unreadable/);
    assert.deepEqual(r.l13Keys(), { 'codex.l13VerifiedAt': 'yesterday' });
  }));

  it('--status prints the live token, the window and the short procedure', async () => withRig(async (r) => {
    const report = await statusJson(r);
    assert.equal(report.live.identity, A);
    assert.equal(report.live.adopted, true);
    assert.equal(report.live.lifetimeMinutes, 60);
    assert.equal(report.live.exp, new Date(T + 30 * MIN).toISOString());
    assert.equal(report.live.nextRefreshAt, new Date(T + 25 * MIN).toISOString());
    assert.deepEqual(report.live.window, { opens: new Date(T - 15 * MIN).toISOString(), closes: new Date(T + 20 * MIN).toISOString() });
    assert.equal(report.procedure.name, 'short');
    assert.deepEqual(report.session, { observation: 'unobserved', evidence: { status: 'unavailable', gaps: ['version-unpinned'] } });
  }));

  it('--status steps say to check again, not to launch, while the pane binding is unknown', async () => withRig(async (r) => {
    r.ps.set(QLB_PARENT, psFailure());
    const report = await statusJson(r);
    assert.equal(report.binding, 'unknown');
    assert.match(report.procedure.steps, /^ps could not read pane 1 or the qlb that launched it; run --status again/);
    assert.doesNotMatch(report.procedure.steps, /--launch/);
  }));

  it('--status names the pane binding launch-required, bound, gone or unknown, and writes nothing', async () => {
    const launchedAt = new Date(T - 10 * MIN).toISOString();
    for (const [name, change, binding, endedAt] of [
      ['no launch row', (r: Rig) => r.setLaunch(null), 'launch-required', null],
      ['the launched child runs', () => {}, 'bound', null],
      ['the launched child exited', (r: Rig) => r.setLaunch({ ...r.launch, endedAt: T - MIN }), 'gone', new Date(T - MIN).toISOString()],
      ['pane 1\'s pid was reused', (r: Rig) => { r.panes[0] = { ...r.panes[0]!, lstart: lstartOf(T - 5 * MIN) }; }, 'gone', null],
      ['pane 1\'s pid is gone', (r: Rig) => { r.panes.length = 0; }, 'gone', null],
      ['the launched Codex home was replaced', replaceHome, 'gone', null],
      ['the qlb that launched pane 1 is gone', (r: Rig) => { r.supervisors.length = 0; }, 'gone', null],
      ['the qlb that launched pane 1 is an unreaped zombie', (r: Rig) => { r.ps.set(QLB_PARENT, 'Z'); }, 'gone', null],
      ['pane 1 is an unreaped zombie', (r: Rig) => { r.ps.set(PANE, 'Z'); }, 'gone', null],
      ['ps cannot read the qlb that launched pane 1', (r: Rig) => { r.ps.set(QLB_PARENT, psFailure()); }, 'unknown', null],
      ['ps cannot read pane 1', (r: Rig) => { r.ps.set(PANE, psFailure()); }, 'unknown', null],
      ['ps prints a state it cannot parse for pane 1', (r: Rig) => { r.ps.set(PANE, '?'); }, 'unknown', null],
      ['a launch row written before rows named their launching qlb', (r: Rig) => {
        const { parentPid: _pid, parentLstart: _lstart, ...older } = r.launch;
        r.sql("UPDATE config SET value = ? WHERE key = 'codex.l13Launch'", JSON.stringify(older));
      }, 'launch-required', null],
    ] as const) {
      await withRig(async (r) => {
        change(r);
        const before = readFileSync(r.dbPath);
        const report = await statusJson(r);
        assert.equal(report.binding, binding, name);
        assert.deepEqual(report.launch, binding === 'launch-required' ? null : { pid: PANE, launchedAt, endedAt }, name);
        r.out.length = 0;
        assert.equal(await r.run(['--status']), 0);
        assert.ok(r.out.some((line) => line.startsWith(`pane binding: ${binding}`)), `${name}: ${r.out.join('\n')}`);
        assert.deepEqual(readFileSync(r.dbPath), before, name);
      });
    }
  });

  it('--status steps name --launch until pane 1 is bound, then --begin, and never call the binding unavailable', async () => {
    const short = null;
    const long = codexDoc('user-a', 'account-a', { exp: T + 2 * DAY_MS, iat: T - 5 * DAY_MS, lastRefresh: new Date(T - 7 * DAY_MS).toISOString() });
    const blackout = codexDoc('user-a', 'account-a', { exp: T + 2 * DAY_MS, iat: T - 5 * DAY_MS, lastRefresh: new Date(T - 9 * DAY_MS).toISOString() });
    for (const [doc, procedure, unbound, bound] of [
      [short, 'short', /start pane 1 with qlb codex verify-l13 --launch.*then run --begin in the window/, /^pane 1 is bound: run --begin in the window/],
      [long, 'long', /start pane 1 with qlb codex verify-l13 --launch before the pane deadline/, /^pane 1 is bound: send nothing in it.*then run --begin/],
      [blackout, 'blackout', /pane 1 is not bound and the pane deadline has passed.*this token's window cannot be used/, /^pane 1 is bound: send nothing in it.*then run --begin/],
    ] as const) {
      for (const launched of [false, true]) {
        await withRig(async (r) => {
          if (doc !== null) writeFileSync(r.authPath, JSON.stringify(doc));
          if (!launched) r.setLaunch(null);
          const report = await statusJson(r);
          assert.equal(report.procedure.name, procedure);
          assert.match(report.next, launched ? bound : unbound, `${procedure} ${launched}`);
          assert.equal(report.procedure.steps, report.next);
          r.out.length = 0;
          assert.equal(await r.run(['--status']), 0);
          assert.doesNotMatch(r.out.join('\n'), /unavailable-in-this-build|binding is unavailable/);
        });
      }
    }
  });

  it('--status names the long procedure and its pane deadline when last_refresh + 8 d comes before the window', async () => withRig(async (r) => {
    const lastRefresh = T - 7 * DAY_MS;
    writeFileSync(r.authPath, JSON.stringify(codexDoc('user-a', 'account-a', { exp: T + 2 * DAY_MS, iat: T - 5 * DAY_MS, lastRefresh: new Date(lastRefresh).toISOString() })));
    const report = await statusJson(r);
    assert.deepEqual([report.procedure.name, report.procedure.paneDeadline], ['long', lastRefresh + 8 * DAY_MS]);
    r.out.length = 0;
    assert.equal(await r.run(['--status']), 0);
    assert.ok(r.out.includes(`procedure: long (pane deadline ${new Date(lastRefresh + 8 * DAY_MS).toISOString()})`), r.out.join('\n'));
  }));

  it('--status says next-cycle when last_refresh is missing or the window has closed', async () => {
    await withRig(async (r) => {
      writeFileSync(r.authPath, JSON.stringify(codexDoc('user-a', 'account-a', { lastRefresh: null })));
      assert.equal((await statusJson(r)).procedure.name, 'next-cycle');
    });
    await withRig(async (r) => {
      r.clock.now = T + 21 * MIN;
      assert.equal((await statusJson(r)).procedure.name, 'next-cycle');
    });
  });

  it('--status says blackout when the deadline passed and a fresh A session exists', async () => {
    const lastRefresh = T - 9 * DAY_MS;
    const doc = codexDoc('user-a', 'account-a', { exp: T + 2 * DAY_MS, iat: T - 5 * DAY_MS, lastRefresh: new Date(lastRefresh).toISOString() });
    await withRig(async (r) => {
      writeFileSync(r.authPath, JSON.stringify(doc));
      assert.equal((await statusJson(r)).procedure.name, 'blackout');
    });
    await withRig(async (r) => {
      writeFileSync(r.authPath, JSON.stringify(doc));
      r.panes.length = 0;
      assert.equal((await statusJson(r)).procedure.name, 'next-cycle');
    });
    await withRig(async (r) => {
      writeFileSync(r.authPath, JSON.stringify(doc));
      r.panes[0] = { ...r.panes[0]!, lstart: lstartOf(T - 30 * MIN) };
      assert.equal((await statusJson(r)).procedure.name, 'next-cycle');
    });
  });

  it('--status reads the fresh session for the live login, not the last attempt\'s A', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin']), 0, stderrOf(r));
    const lastRefresh = T - 9 * DAY_MS;
    writeFileSync(r.authPath, JSON.stringify(codexDoc('user-b', 'account-b', { exp: T + 2 * DAY_MS, iat: T - 5 * DAY_MS, lastRefresh: new Date(lastRefresh).toISOString() })));
    assert.equal((await statusJson(r)).procedure.name, 'next-cycle');
  }));

  it('--status says unreachable when the lifetime is under 20 minutes', async () => withRig(async (r) => {
    writeFileSync(r.authPath, JSON.stringify(codexDoc('user-a', 'account-a', { exp: T + 15 * MIN, iat: T - 4 * MIN })));
    assert.equal((await statusJson(r)).procedure.name, 'unreachable');
  }));

  it('--status says spend-held and names the recovery', async () => withRig(async (r) => {
    r.sql('INSERT INTO config (key, value) VALUES (?, ?)', `codex.spend.${A}.${codexFingerprint(r.aDoc)}`, String(T - MIN));
    const report = await statusJson(r);
    assert.deepEqual(report.procedure.recovery, [`qlb codex refresh ${A} --force`, `qlb codex add --replace ${A}`]);
    r.out.length = 0;
    assert.equal(await r.run(['--status']), 0);
    assert.ok(r.out.includes('procedure: spend-held'), r.out.join('\n'));
  }));

  it('the spend-held recovery --status prints runs through the production parser', async (t) => withRig(async (r) => {
    r.sql("UPDATE active_login SET account_id = ? WHERE provider = 'openai-codex'", B);
    r.sql("INSERT INTO codex_live_observations (ts, identity, lineage_fp, by) VALUES (?, ?, NULL, 'qlb-switch')", T - 180 * MIN, B);
    r.sql('INSERT INTO config (key, value) VALUES (?, ?)', `codex.spend.${A}.${codexFingerprint(r.aDoc)}`, String(T - MIN));
    assert.equal(await r.run(['--status']), 0);
    const printed = r.out.flatMap((line) => /^\s+\d+\. qlb (.+)$/.exec(line)?.[1] ?? []);
    assert.deepEqual(printed, [`codex refresh ${A} --force`, `codex add --replace ${A}`]);
    let posts = 0;
    const refuse = (): never => { posts += 1; throw new Error('the spend-held recovery must not send a refresh'); };
    t.mock.method(https, 'request', refuse);
    t.mock.method(http, 'request', refuse);
    const listed = t.mock.method(codexSessions, 'list', async (): Promise<CodexProcess[]> => []);
    const replaced: Array<string | undefined> = [];
    for (const line of printed) {
      const resolved = resolveCommand(line.split(' '));
      assert.ok(resolved, line);
      const exit = resolved.command.name === 'codex add'
        ? await runCodexAddCommand(resolved.args, r.ctx, {
          openStore,
          add: (async (input: { replace?: string }) => { replaced.push(input.replace); return { added: false, slotId: A }; }) as never,
          productionDeps: (() => ({})) as never,
        })
        : await resolved.command.execute!(resolved.args, r.ctx);
      assert.notEqual(exit, 2, `${line}: ${stderrOf(r)}`);
    }
    assert.equal(posts, 0);
    assert.equal(listed.mock.callCount(), 1, 'the refresh read the stand-in process list, not the machine\'s');
    assert.ok(r.out.includes(`${A}: spend-held`), r.out.join('\n'));
    assert.deepEqual(replaced, [A]);
    assert.equal(r.config(`codex.spend.${A}.${codexFingerprint(r.aDoc)}`), String(T - MIN));
  }));

  it('--watch and --complete exit 3 not-implemented and write nothing', async () => withRig(async (r) => {
    assert.equal(await r.run(['--begin']), 0);
    const before = r.l13Keys();
    for (const args of [['--watch'], ['--complete'], ['--complete', '--pre-switch']]) {
      assert.equal(await r.run(args), 3);
      assert.ok(stderrOf(r).includes(`${args[0]} refused: not-implemented`), stderrOf(r));
    }
    assert.deepEqual(r.l13Keys(), before);
  }));

  it('rejects other arguments with usage exit 2', async () => withRig(async (r) => {
    for (const args of [[], ['--begin', '--json'], ['--status', '--restart'], ['--mark-message', 'x'], ['--complete', '--force']]) {
      assert.equal(await r.run(args), 2, args.join(' '));
    }
  }));

  it('no token or full fingerprint in any output', async () => withRig(async (r) => {
    r.sql('INSERT INTO config (key, value) VALUES (?, ?)', `codex.spend.${A}.${codexFingerprint(r.aDoc)}`, String(T - MIN));
    await r.run(['--status']);
    await r.run(['--status', '--json']);
    await r.run(['--begin']);
    r.sql('DELETE FROM config WHERE key LIKE ?', 'codex.spend.%');
    await r.run(['--begin']);
    await r.run(['--status']);
    await r.run(['--status', '--json']);
    const output = [...r.out, ...r.err].join('\n');
    for (const secret of [r.aDoc.tokens.access_token, r.aDoc.tokens.refresh_token, r.aDoc.tokens.id_token, codexFingerprint(r.aDoc), 'fixture-refresh']) {
      assert.equal(output.includes(secret as string), false, `output leaks ${String(secret).slice(0, 12)}`);
    }
  }));

  it('live: status, begin, status and restart exit 0 through the production entry', async () => withRig(async (r) => {
    const exits: number[] = [];
    exits.push(await r.run(['--status']));
    exits.push(await r.run(['--begin']));
    exits.push(await r.run(['--status']));
    r.clock.now = T + MIN;
    exits.push(await r.run(['--begin', '--restart']));
    assert.deepEqual(exits, [0, 0, 0, 0], stderrOf(r));
    assert.ok(r.out.some((line) => line.startsWith(`attempt: ${'a'.repeat(32)} begun`)), r.out.join('\n'));
  }));
});

describe('CX7 D28 procedure', () => {
  const base = { now: T, exp: T + 30 * MIN, iat: T - 30 * MIN, lastRefresh: T - 30 * MIN, spendHeldA: null, freshASession: false };

  it('spend-held comes first and names refresh --force, then add --replace', () => {
    assert.deepEqual(l13Procedure({ ...base, iat: T + 25 * MIN, spendHeldA: A }),
      { name: 'spend-held', recovery: [`qlb codex refresh ${A} --force`, `qlb codex add --replace ${A}`] });
  });

  it('a last_refresh in the future is next-cycle', () => {
    assert.deepEqual(l13Procedure({ ...base, lastRefresh: T + MIN }), { name: 'next-cycle' });
  });

  it('the window closes 10 minutes before expiry', () => {
    assert.deepEqual(l13Procedure({ ...base, now: T + 20 * MIN }), { name: 'short' });
    assert.deepEqual(l13Procedure({ ...base, now: T + 20 * MIN + 1 }), { name: 'next-cycle' });
  });

  it('a lifetime of exactly 20 minutes is reachable', () => {
    assert.deepEqual(l13Procedure({ ...base, exp: T + 15 * MIN, iat: T - 5 * MIN }), { name: 'short' });
  });

  it('long ends at the pane deadline itself, where the D28 refresh-age rule says Codex may refresh on use', () => {
    const paneDeadline = T;
    const long = { ...base, exp: T + 2 * DAY_MS, iat: T - 5 * DAY_MS, lastRefresh: paneDeadline - 8 * DAY_MS };
    assert.deepEqual(l13Procedure({ ...long, now: paneDeadline - 1 }), { name: 'long', paneDeadline });
    assert.deepEqual(l13Procedure({ ...long, now: paneDeadline }), { name: 'next-cycle' });
    assert.deepEqual(l13Procedure({ ...long, now: paneDeadline, freshASession: true }), { name: 'blackout', paneDeadline });
  });
});

/**
 * A stand-in for Codex: it notes its own pid and arguments in the home it was started with, then idles until told to exit.
 * The note is renamed into place, so a reader never sees it half written.
 */
const FAKE_CODEX = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CODEX_HOME;
const marker = path.join(home, 'fake-codex-launched.json');
fs.writeFileSync(marker + '.tmp', JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }));
fs.renameSync(marker + '.tmp', marker);
const timer = setInterval(() => { if (fs.existsSync(path.join(home, 'fake-codex-exit'))) clearInterval(timer); }, 20);
setTimeout(() => process.exit(2), 60000).unref();
`;

interface FakeCodex { binary: string; pathDir: string }

function fakeCodex(parent: string, { manifest = true, executable = true } = {}): FakeCodex {
  const cask = join(parent, 'cask');
  mkdirSync(join(cask, 'bin'), { recursive: true });
  const binary = join(cask, 'bin', 'codex');
  writeFileSync(binary, FAKE_CODEX);
  chmodSync(binary, executable ? 0o755 : 0o644);
  if (manifest) writeFileSync(join(cask, 'codex-package.json'), JSON.stringify({ version: '0.174.0', entrypoint: 'bin/codex' }));
  const pathDir = join(parent, 'path-bin');
  mkdirSync(pathDir);
  symlinkSync(binary, join(pathDir, 'codex'));
  return { binary, pathDir };
}

async function waitFor<T>(read: () => T | null, what: string): Promise<T> {
  const deadline = performance.now() + 15_000;
  for (;;) {
    const value = read();
    if (value !== null) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

const markerIn = (home: string): { pid: number; argv: string[] } | null => {
  const path = join(home, 'fake-codex-launched.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as { pid: number; argv: string[] } : null;
};

const markerOf = (r: Rig): { pid: number; argv: string[] } | null => markerIn(r.codexHome);

/** Points `link` at `target`, replacing any earlier link in one rename. */
function pointHome(link: string, target: string): void {
  const next = `${link}.next`;
  rmSync(next, { force: true });
  symlinkSync(target, next);
  renameSync(next, link);
}

/** A second Codex home holding B's login, with the watched auth path going through a symlink that starts at `initial`. */
function linkedHomes(r: Rig, initial: 'a' | 'b'): { link: string; bHome: string } {
  const bHome = join(r.root, 'codex-b');
  mkdirSync(bHome);
  writeFileSync(join(bHome, 'auth.json'), JSON.stringify(codexDoc('user-b', 'account-b')));
  const link = join(r.root, 'codex-link');
  pointHome(link, initial === 'a' ? r.codexHome : bHome);
  r.ctx.config.codexAuthJsonPath = join(link, 'auth.json');
  return { link, bHome };
}

/** Calls `onLine` after each line `--launch` prints, as the operator's terminal would show it. */
function onPrint(r: Rig, onLine: (line: string) => void): void {
  const print = r.ctx.stdout;
  r.ctx.stdout = (line) => {
    print(line);
    onLine(line);
  };
}

/** A spawned pane that outlives SIGKILL past the stop bound, as a child stuck in the kernel would. */
class StuckPane extends EventEmitter {
  readonly pid = 99_999;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly signals: string[] = [];
  unrefed = false;
  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(String(signal));
    return true;
  }
  unref(): void {
    this.unrefed = true;
  }
}

const sightPs = (pid: number) => sightProcess(pid, { source: 'ps' });

/** A rig with no Codex process and no launch row, so `--launch` is admitted. */
async function withLaunchRig(body: (r: Rig, fake: FakeCodex, deps: Partial<VerifyL13Deps>) => Promise<void>, at = T): Promise<void> {
  await withRig(async (r) => {
    r.panes.length = 0;
    r.setLaunch(null);
    const fake = fakeCodex(r.root);
    await body(r, fake, {
      codexBinary: installedCodexBinary(fake.pathDir), sightProcess: sightPs, liveness: (recorded) => recordedLiveness(recorded, { source: 'ps' }),
    });
  }, at);
}

const launchedNothing = (r: Rig): void => {
  assert.equal(markerOf(r), null, 'no Codex was started');
  assert.equal(r.launchRow(), null, 'no launch row was written');
};

describe('CX7b qlb codex verify-l13 --launch', () => {
  it('--launch starts the manifest-owned Codex with exactly --no-daemon on the watched home, records the child, and --begin binds it', async () => {
    const at = Math.floor(Date.now() / 1_000) * 1_000;
    await withLaunchRig(async (r, fake, deps) => {
      const launching = r.run(['--launch'], deps);
      const launched = await waitFor(() => r.launchRow(), 'the launch row');
      const marker = await waitFor(() => markerOf(r), 'the fake Codex marker in the watched home');
      assert.deepEqual(marker.argv, ['--no-daemon']);
      assert.equal(launched.pid, marker.pid);
      assert.deepEqual(await sightPs(marker.pid), { state: 'running', lstart: launched.lstart });
      assert.equal(launched.exe, realpathSync(fake.binary));
      assert.equal(launched.codexHome, r.codexHome);
      assert.equal(launched.homeId, codexHomeIdentity(r.codexHome));
      assert.equal(launched.parentPid, process.pid, 'the row names the qlb that launched pane 1');
      assert.deepEqual(await sightPs(process.pid), { state: 'running', lstart: launched.parentLstart });
      assert.equal(launched.endedAt, null);
      assert.ok(r.out.some((line) => line.startsWith('launching pane 1:')), r.out.join('\n'));

      r.panes.push({ pid: launched.pid, lstart: launched.lstart, host: 'codex' });
      r.supervisors.push({ pid: launched.parentPid, lstart: launched.parentLstart });
      r.facts.set(launched.pid, { exe: launched.exe, args: ['--no-daemon'] });
      assert.equal((await statusJson(r)).binding, 'bound');
      assert.equal(await r.run(['--begin'], deps), 0, stderrOf(r));
      assert.equal(r.config('codex.l13.aSessionBinding'), 'bound');
      assert.deepEqual(JSON.parse(r.config('codex.l13.aSession')!), { pid: launched.pid, lstart: launched.lstart, exe: launched.exe, codexHome: r.codexHome });

      writeFileSync(join(r.codexHome, 'fake-codex-exit'), '');
      assert.equal(await launching, 0, stderrOf(r));
      assert.equal(typeof r.launchRow()?.endedAt, 'number', 'the child\'s exit closed the launch row');
      assert.ok(r.out.includes(`pane 1 (pid ${launched.pid}) exited; its launch binding is closed`), r.out.join('\n'));
      assert.equal((await statusJson(r)).binding, 'gone', 'ps still lists the pid, but the row is closed');
      r.clock.now = at + 31 * MIN;
      assert.equal(await r.run(['--mark-message'], deps), 1);
      assert.equal(r.out.at(-1), 'PROOF-GAP a-session-gone');
    }, at);
  });

  it('--launch refuses flag-off before it resolves Codex or opens the store', async () => withLaunchRig(async (r, _fake, deps) => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${r.dbPath}${suffix}`, { force: true });
    assert.equal(await r.run(['--launch'], { ...deps, flagEnabled: false, codexBinary: null }), 3);
    assert.match(stderrOf(r), /--launch refused: flag-off/);
    assert.equal(existsSync(r.dbPath), false);
    assert.equal(markerOf(r), null);
  }));

  it('--launch with the shipped flag refuses flag-off and starts nothing', async () => withLaunchRig(async (r) => {
    if (CODEX_SWITCH_COMMAND_ENABLED) return;
    assert.equal(await createCodexVerifyL13Command().execute!(['--launch'], r.ctx), 3);
    assert.match(stderrOf(r), /--launch refused: flag-off/);
    launchedNothing(r);
  }));

  for (const [name, binary] of [
    ['no codex is on PATH', (): string | null => null],
    ['the codex on PATH has no package manifest', (r: Rig) => installedCodexBinary(fakeCodex(join(r.root, 'bare'), { manifest: false }).pathDir)],
    ['the manifest-owned codex has whitespace in its path', (r: Rig) => installedCodexBinary(fakeCodex(join(r.root, 'with space')).pathDir)],
  ] as const) {
    it(`--launch refuses codex-untrusted when ${name}`, async () => withLaunchRig(async (r, _fake, deps) => {
      assert.equal(await r.run(['--launch'], { ...deps, codexBinary: binary(r) }), 3);
      assert.match(stderrOf(r), /--launch refused: codex-untrusted/);
      launchedNothing(r);
    }));
  }

  it('--launch refuses codex-home-unresolved when the watched Codex file is not auth.json', async () => withLaunchRig(async (r, _fake, deps) => {
    writeFileSync(join(r.codexHome, 'other.json'), JSON.stringify(r.aDoc));
    r.ctx.config.codexAuthJsonPath = join(r.codexHome, 'other.json');
    assert.equal(await r.run(['--launch'], deps), 3);
    assert.match(stderrOf(r), /--launch refused: codex-home-unresolved/);
    launchedNothing(r);
  }));

  for (const [name, change, refusal] of [
    ['A\'s live grant is not its slot\'s', (r: Rig) => writeFileSync(r.authPath, JSON.stringify(codexDoc('user-a', 'account-a', { refresh: 'fixture-refresh-other' }))), /refused: a-not-adopted/],
    ['A is not the live login', (r: Rig) => writeFileSync(r.authPath, JSON.stringify(codexDoc('user-b', 'account-b'))), /refused: a-not-live/],
    ['A\'s grant is spend-held', (r: Rig) => r.sql('INSERT INTO config (key, value) VALUES (?, ?)', `codex.spend.${A}.${codexFingerprint(r.aDoc)}`, String(T - MIN)), /refused: a-spend-held; recover with: /],
    ['another Codex process may hold A', (r: Rig) => r.panes.push({ pid: 5151, lstart: lstartOf(T - 5 * MIN), host: 'codex' }), /refused: a-sessions-many \(pids 5151\)/],
    ['the stop latch is set', (r: Rig) => r.sql("INSERT INTO codex_stage_events (kind, recorded_at) VALUES ('from-a-newer-build', ?)", T - MIN), /refused: stop-latched/],
    ['a switch watch is open', (r: Rig) => r.sql("INSERT INTO codex_watch (switch_id, provider, outgoing, target, next_at, until) VALUES (1, 'openai-codex', ?, ?, ?, ?)", B, A, T, T + 5 * MIN), /refused: watch-open/],
    ['the receipt is already recorded', (r: Rig) => r.sql("INSERT INTO config (key, value) VALUES ('codex.l13VerifiedAt', ?)", String(T - DAY_MS)), /refused: already-verified/],
    ['the lifecycle phase is not cutover', (r: Rig) => r.sql("UPDATE lifecycle SET state = 'retired'"), /refused: phase=retired/],
    ['A\'s access token expires in under 10 minutes, leaving no --begin window', (r: Rig) => { r.clock.now = T + 21 * MIN; }, /refused: a-window/],
  ] as const) {
    it(`--launch refuses, starting nothing, when ${name}`, async () => withLaunchRig(async (r, _fake, deps) => {
      change(r);
      assert.equal(await r.run(['--launch'], deps), 3);
      assert.match(stderrOf(r), refusal);
      launchedNothing(r);
    }));
  }

  it('--launch refuses launch-failed and records nothing when Codex cannot be started', async () => withLaunchRig(async (r, _fake, deps) => {
    const unrunnable = fakeCodex(join(r.root, 'unrunnable'), { executable: false });
    assert.equal(await r.run(['--launch'], { ...deps, codexBinary: installedCodexBinary(unrunnable.pathDir) }), 3);
    assert.match(stderrOf(r), /--launch refused: launch-failed/);
    launchedNothing(r);
  }));

  it('--launch refuses launch-failed and records nothing when spawning Codex throws', async () => withLaunchRig(async (r, _fake, deps) => {
    const interruptListeners = process.listenerCount('SIGINT');
    assert.equal(await r.run(['--launch'], { ...deps, spawnPane: () => { throw new Error('spawn EMFILE'); } }), 3);
    assert.match(stderrOf(r), /--launch refused: launch-failed/);
    launchedNothing(r);
    assert.equal(process.listenerCount('SIGINT'), interruptListeners, 'the Ctrl-C guard is removed');
  }));

  it('--launch ignores Ctrl-C from before it starts Codex until Codex exits, so an interrupt cannot stop it while it holds the locks', async () => withLaunchRig(async (r, _fake, deps) => {
    const interruptListeners = process.listenerCount('SIGINT');
    let atSpawn = -1;
    const launching = r.run(['--launch'], {
      ...deps,
      spawnPane: (binary, args, env) => {
        atSpawn = process.listenerCount('SIGINT');
        return spawn(binary, [...args], { env, stdio: 'ignore' });
      },
    });
    await waitFor(() => r.launchRow(), 'the launch row');
    writeFileSync(join(r.codexHome, 'fake-codex-exit'), '');
    assert.equal(await launching, 0, stderrOf(r));
    assert.equal(atSpawn, interruptListeners + 1, 'a Ctrl-C guard is in place when Codex starts');
    assert.equal(process.listenerCount('SIGINT'), interruptListeners, 'and removed once Codex exits');
  }));

  it('--launch resolves the watched home inside the locks, so a home retargeted while it waits is the one it both checks and starts', async () => withLaunchRig(async (r, _fake, deps) => {
    const { link, bHome } = linkedHomes(r, 'b');
    const launching = r.run(['--launch'], {
      ...deps,
      withLock: (dbPath, fn) => withCodexSwitchLocks({ dbPath, authLockOptions: { env: r.ctx.env } }, (assertHeld) => {
        pointHome(link, r.codexHome);
        return fn(assertHeld);
      }),
    });
    const launched = await waitFor(() => r.launchRow(), 'the launch row');
    await waitFor(() => markerIn(r.codexHome) ?? markerIn(bHome), 'the fake Codex marker');
    for (const home of [r.codexHome, bHome]) writeFileSync(join(home, 'fake-codex-exit'), '');
    assert.equal(await launching, 0, stderrOf(r));
    assert.equal(launched.codexHome, r.codexHome, 'the row names the home whose auth.json admitted A');
    assert.notEqual(markerIn(r.codexHome), null, 'Codex started in that home');
    assert.equal(markerIn(bHome), null, 'and not in the home the path named before the locks');
  }));

  it('--launch reads A\'s grant from the home it resolved, not through the configured path a second time', async () => withLaunchRig(async (r, _fake, deps) => {
    const { link, bHome } = linkedHomes(r, 'b');
    for (const home of [r.codexHome, bHome]) writeFileSync(join(home, 'fake-codex-exit'), '');
    const retargetAfterResolving = async (): Promise<CodexProcess[]> => {
      pointHome(link, r.codexHome);
      return r.panes;
    };
    assert.equal(await r.run(['--launch'], { ...deps, listProcesses: retargetAfterResolving }), 3);
    assert.match(stderrOf(r), /--launch refused: a-not-live/);
    assert.equal(markerIn(r.codexHome) ?? markerIn(bHome), null, 'no Codex was started');
    assert.equal(r.launchRow(), null);
  }));

  it('--launch refuses codex-home-changed, starting nothing, when the watched home is replaced after its checks', async () => withLaunchRig(async (r, _fake, deps) => {
    onPrint(r, (line) => {
      if (!line.startsWith('launching pane 1')) return;
      replaceHome(r);
      writeFileSync(join(r.codexHome, 'fake-codex-exit'), '');
    });
    assert.equal(await r.run(['--launch'], deps), 3);
    assert.match(stderrOf(r), /--launch refused: codex-home-changed/);
    launchedNothing(r);
  }));

  it('--launch starts Codex in the home it resolved even when the configured path is retargeted just before the spawn', async () => withLaunchRig(async (r, _fake, deps) => {
    const { link, bHome } = linkedHomes(r, 'a');
    onPrint(r, (line) => {
      if (line.startsWith('launching pane 1')) pointHome(link, bHome);
    });
    const launching = r.run(['--launch'], deps);
    const launched = await waitFor(() => r.launchRow(), 'the launch row');
    await waitFor(() => markerIn(r.codexHome) ?? markerIn(bHome), 'the fake Codex marker');
    for (const home of [r.codexHome, bHome]) writeFileSync(join(home, 'fake-codex-exit'), '');
    assert.equal(await launching, 0, stderrOf(r));
    assert.equal(launched.codexHome, r.codexHome);
    assert.notEqual(markerIn(r.codexHome), null);
    assert.equal(markerIn(bHome), null);
  }));

  it('--launch starts Codex with no variable through which Codex 0.174.0 takes its login, home or auth endpoints from the environment', async () => withLaunchRig(async (r, _fake, deps) => {
    Object.assign(r.ctx.env, {
      CODEX_ACCESS_TOKEN: 'fixture-access-token', CODEX_API_KEY: 'fixture-api-key', CODEX_SQLITE_HOME: join(r.root, 'sqlite'),
      CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'http://127.0.0.1:9/token', CODEX_REMOTE_AUTH_TOKEN: 'fixture-remote-token',
      OPENAI_API_KEY: 'fixture-openai-key', OPENAI_FEDERATION_RULE_ID: 'fixture-rule', OPENAI_IDENTITY_TOKEN_FILE: join(r.root, 'identity-token'),
      SPIFFE_ENDPOINT_SOCKET: 'unix:///fixture.sock', QLB_FIXTURE_KEPT: 'kept',
    });
    let given: NodeJS.ProcessEnv | undefined;
    const launching = r.run(['--launch'], {
      ...deps,
      spawnPane: (binary, args, env) => {
        given = env;
        return spawn(binary, [...args], { env, stdio: 'ignore' });
      },
    });
    await waitFor(() => r.launchRow(), 'the launch row');
    writeFileSync(join(r.codexHome, 'fake-codex-exit'), '');
    assert.equal(await launching, 0, stderrOf(r));
    assert.deepEqual(Object.keys(given!).filter((key) => /^(CODEX|OPENAI)_/.test(key) || key === 'SPIFFE_ENDPOINT_SOCKET'), ['CODEX_HOME']);
    assert.equal(given!.CODEX_HOME, r.codexHome);
    assert.equal(given!.QLB_FIXTURE_KEPT, 'kept');
    assert.equal(r.ctx.env.CODEX_ACCESS_TOKEN, 'fixture-access-token', 'QLB\'s own environment is left alone');
  }));

  it('--launch leaves the locks within the stop bound and refuses launch-failed with the pid when pane 1 outlives SIGKILL', { timeout: 20_000 }, async () => withLaunchRig(async (r, _fake, deps) => {
    const pane = new StuckPane();
    const started = performance.now();
    const exit = await r.run(['--launch'], {
      ...deps,
      paneStopWaitMs: 200,
      spawnPane: () => {
        setImmediate(() => pane.emit('spawn'));
        return pane as unknown as ChildProcess;
      },
      sightProcess: async (pid) => (pid === pane.pid ? { state: 'unknown' } : sightPs(pid)),
    });
    assert.equal(exit, 3);
    assert.match(stderrOf(r), new RegExp(`--launch refused: launch-failed \\(pid ${pane.pid} did not exit within 200 ms of SIGKILL\\)`));
    assert.ok(performance.now() - started < 5_000, 'it stopped waiting at the bound');
    assert.deepEqual(pane.signals, ['SIGKILL']);
    assert.ok(pane.unrefed, 'QLB can exit while the stuck pane lingers');
    assert.equal(r.launchRow(), null, 'nothing binds the stuck pane');
    const free = await withCodexSwitchLocks({ dbPath: r.dbPath, authLockOptions: { env: r.ctx.env } }, async () => 'free');
    assert.equal(free, 'free', 'both locks were released');
  }));

  it('--launch records nothing when the child was reaped before its start time was read, since its pid may be reused', async () => withLaunchRig(async (r, _fake, deps) => {
    writeFileSync(join(r.codexHome, 'fake-codex-exit'), '');
    let child: ChildProcess | undefined;
    const exit = await r.run(['--launch'], {
      ...deps,
      spawnPane: (binary, args, env) => (child = spawn(binary, [...args], { env, stdio: 'ignore' })),
      sightProcess: async (pid) => {
        if (pid === process.pid) return sightPs(pid);
        if (child!.exitCode === null && child!.signalCode === null) await once(child!, 'exit');
        return { state: 'running', lstart: lstartOf(T) };
      },
    });
    assert.equal(exit, 3);
    assert.match(stderrOf(r), /--launch refused: launch-exited/);
    assert.equal(r.launchRow(), null);
  }));

  it('--launch stops pane 1 and records nothing when the switch lock is lost before the launch row commits', async () => withLaunchRig(async (r, _fake, deps) => {
    const lost = new Error('codex switch lock lost');
    let child: ChildProcess | undefined;
    await assert.rejects(r.run(['--launch'], {
      ...deps,
      spawnPane: (binary, args, env) => (child = spawn(binary, [...args], { env, stdio: 'ignore' })),
      withLock: (dbPath, fn) => withCodexSwitchLocks({ dbPath, authLockOptions: { env: r.ctx.env } }, (assertHeld) => fn(() => {
        if (child !== undefined) throw lost;
        assertHeld();
      })),
    }), lost);
    assert.equal(r.launchRow(), null);
    assert.ok(child !== undefined && (child.exitCode !== null || child.signalCode !== null), 'pane 1 was stopped and reaped');
  }));
});

describe('qlb codex verify-l13 on Linux from stage m2 (SAN-384)', () => {
  const site = { platform: 'linux', stage: 'm2' } as const;
  const PANE_TICKS = 5_000n;
  const PARENT_TICKS = 4_000n;
  const pane = (state = 'S', ticks = PANE_TICKS) => ({ state, ticks, comm: 'codex' });
  const parent = { state: 'S', ticks: PARENT_TICKS, comm: 'node' };
  const roots: string[] = [];
  after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

  function procReaders(processes: NonNullable<FakeProc['processes']>): Partial<VerifyL13Deps> {
    const procRoot = fakeProcRoot(provenReader(processes));
    roots.push(procRoot);
    const probePid: PidProbe = (pid) => (String(pid) in processes ? 'present' : 'absent');
    return {
      listProcesses: () => codexSessions.list({ site, procRoot }),
      liveness: (recorded) => recordedLiveness(recorded, { site, procRoot, probePid }),
    };
  }

  const launchedOnLinux = (r: Rig, lstart = procIdentity(PANE_TICKS)): void =>
    r.setLaunch({ ...r.launch, lstart, parentLstart: procIdentity(PARENT_TICKS) });

  it('--status reads pane 1 bound while it and its qlb run, gone once either is, and unknown for another namespace', async () => {
    for (const [name, processes, lstart, binding] of [
      ['both run', { [PANE]: pane(), [QLB_PARENT]: parent }, undefined, 'bound'],
      ['the qlb that launched pane 1 exited', { [PANE]: pane() }, undefined, 'gone'],
      ['pane 1 exited', { [QLB_PARENT]: parent }, undefined, 'gone'],
      ['pane 1 is an unreaped zombie', { [PANE]: pane('Z'), [QLB_PARENT]: parent }, undefined, 'gone'],
      ['a later process holds pane 1\'s pid', { [PANE]: pane('S', PANE_TICKS + 1n), [QLB_PARENT]: parent }, undefined, 'gone'],
      ['the launch row is from another pid namespace', { [QLB_PARENT]: parent }, procIdentity(PANE_TICKS, { pidNs: '4026532001' }), 'unknown'],
    ] as const) {
      await withRig(async (r) => {
        launchedOnLinux(r, lstart);
        r.out.length = 0;
        assert.equal(await r.run(['--status', '--json'], procReaders(processes)), 0, stderrOf(r));
        assert.equal((JSON.parse(r.out.at(-1)!) as { binding: string }).binding, binding, name);
      });
    }
  });

  it('--begin refuses a-session-stale, writing nothing, since a /proc start has no wall time to order against the grant', async () => withRig(async (r) => {
    launchedOnLinux(r);
    const before = r.l13Keys();
    assert.equal(await r.run(['--begin'], procReaders({ [PANE]: pane(), [QLB_PARENT]: parent })), 3);
    assert.match(stderrOf(r), /refused: a-session-stale/);
    assert.deepEqual(r.l13Keys(), before);
  }));
});


describe('qlb codex verify-l13 --status on Linux before stage m2 (SAN-405, SAN-406)', () => {
  const unreadLine = (refusal: string): string => `process list: unreadable (${refusal}: Codex processes are not read on Linux before stage m2)`;

  /** The production readers at `site`, with `ps` and `lsof` failing the test if any of them runs. */
  function readersAt(site: { platform: NodeJS.Platform; stage: 'dark' | 'm1' | 'm2' }, ran: string[]): Partial<VerifyL13Deps> {
    const runPs: PsRunner = async (command) => { ran.push(command); throw new Error('not expected to run'); };
    return {
      listProcesses: () => codexSessions.list({ site, runPs }),
      processesUnread: () => codexSessions.codexProcessesUnread({ site, runPs }),
      liveness: (recorded) => recordedLiveness(recorded, { site, runPs }),
      inspectProcess: (pid) => codexSessions.inspectCodexProcess(pid, { site, runPs, runLsof: runPs }),
    };
  }

  async function statusAt(r: Rig, readers: Partial<VerifyL13Deps>): Promise<{ text: string[]; json: Record<string, unknown> }> {
    r.out.length = 0;
    assert.equal(await r.run(['--status'], readers), 0, stderrOf(r));
    const text = [...r.out];
    r.out.length = 0;
    assert.equal(await r.run(['--status', '--json'], readers), 0, stderrOf(r));
    return { text, json: JSON.parse(r.out.at(-1)!) as Record<string, unknown> };
  }

  for (const [stage, refusal] of [['dark', 'linux-port-dark'], ['m1', 'linux-m2-pending']] as const) {
    const site = { platform: 'linux', stage } as const;

    it(`at ${stage}, says the process list is unreadable with or without a live login and a launch row, and runs no ps`, async () => {
      for (const [name, change] of [
        ['a live login and a launch row', () => {}],
        ['no Codex auth.json', (r: Rig) => rmSync(r.authPath)],
        ['no Codex auth.json and no launch row', (r: Rig) => { rmSync(r.authPath); r.setLaunch(null); }],
        ['a live login and no launch row', (r: Rig) => r.setLaunch(null)],
      ] as const) {
        await withRig(async (r) => {
          change(r);
          const ran: string[] = [];
          const { text, json } = await statusAt(r, readersAt(site, ran));
          assert.ok(text.includes(unreadLine(refusal)), `${name}: ${text.join('\n')}`);
          assert.equal(json.processList, 'unreadable', name);
          assert.deepEqual(ran, [], name);
        });
      }
    });

    it(`at ${stage}, names the stage, not ps, for a launched pane 1 it does not read`, async () => withRig(async (r) => {
      const { text, json } = await statusAt(r, readersAt(site, []));
      assert.equal(json.binding, 'unknown');
      assert.ok(text.includes(`pane binding: unknown (pane 1 pid ${PANE} is not read: ${refusal}: Codex processes are not read on Linux before stage m2)`),
        text.join('\n'));
      for (const line of text) assert.doesNotMatch(line, /\bps could not read\b/, line);
      const procedure = json.procedure as { steps: string };
      assert.equal(procedure.steps, `pane 1 is not read on Linux before stage m2 (${refusal}); run --status again once the stage opens`);
      assert.equal(json.next, procedure.steps);
    }));

    it(`at ${stage}, names the stage in the steps only for a next-cycle that rests on the unread session list`, async () => {
      const pastPaneDeadline = codexDoc('user-a', 'account-a', { exp: T + 2 * DAY_MS, iat: T - 5 * DAY_MS, lastRefresh: new Date(T - 9 * DAY_MS).toISOString() });
      const nextCycle = 'this token cannot be used: let A refresh once, run qlb codex import-active, then check --status again';
      for (const [name, change, procedureName, steps] of [
        ['the pane deadline passed and no session was read', (r: Rig) => writeFileSync(r.authPath, JSON.stringify(pastPaneDeadline)), 'next-cycle',
          `whether a Codex session on A started after its grant is not read on Linux before stage m2 (${refusal}); run --status again once the stage opens`],
        ['the window closed', (r: Rig) => { r.clock.now = T + 21 * MIN; }, 'next-cycle', nextCycle],
        ['last_refresh is missing', (r: Rig) => writeFileSync(r.authPath, JSON.stringify(codexDoc('user-a', 'account-a', { lastRefresh: null }))), 'next-cycle', nextCycle],
        ['the lifetime is under 20 minutes', (r: Rig) => writeFileSync(r.authPath, JSON.stringify(codexDoc('user-a', 'account-a', { exp: T + 15 * MIN, iat: T - 4 * MIN }))),
          'unreachable', 'the access-token lifetime is under 20 minutes; stop and record it'],
        ['A is spend-held', (r: Rig) => r.sql('INSERT INTO config (key, value) VALUES (?, ?)', `codex.spend.${A}.${codexFingerprint(r.aDoc)}`, String(T - MIN)),
          'spend-held', 'run the recovery commands in order until one admits A, then check --status again'],
      ] as const) {
        await withRig(async (r) => {
          change(r);
          const { json } = await statusAt(r, readersAt(site, []));
          const procedure = json.procedure as { name: string; steps: string };
          assert.equal(procedure.name, procedureName, name);
          assert.equal(procedure.steps, steps, name);
          assert.equal(json.next, steps, name);
        });
      }
    });

    // The store refusal comes before the stage: it reads nothing, so it names no process list (docs/CLI.md says so).
    it(`at ${stage}, refuses no-store before it names the unread process list`, async () => withRig(async (r) => {
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${r.dbPath}${suffix}`, { force: true });
      r.out.length = 0;
      assert.equal(await r.run(['--status'], readersAt(site, [])), 3);
      assert.deepEqual(r.out, []);
      assert.deepEqual(r.err, ['codex verify-l13 --status refused: no-store']);
      assert.equal(await r.run(['--status', '--json'], readersAt(site, [])), 3);
      assert.deepEqual(r.out, ['{"ok":false,"reason":"no-store"}']);
    }));
  }

  it('on macOS and at m2, prints no process-list line, with or without a live login', async () => {
    for (const site of [{ platform: 'darwin', stage: 'dark' }, { platform: 'linux', stage: 'm2' }] as const) {
      for (const [name, change] of [['a live login', () => {}], ['no Codex auth.json', (r: Rig) => rmSync(r.authPath)]] as const) {
        await withRig(async (r) => {
          change(r);
          assert.equal(codexSessions.codexProcessesUnread({ site }), null);
          const { text, json } = await statusAt(r, { processesUnread: () => codexSessions.codexProcessesUnread({ site }) });
          assert.ok(!text.some((line) => line.startsWith('process list:')), `${site.platform}/${site.stage} ${name}: ${text.join('\n')}`);
          assert.equal('processList' in json, false, name);
        });
      }
    }
  });
});
