import { existsSync } from 'node:fs';

import { ClaudeCodeLockTimeout } from '../cc-locks';
import { codexFingerprint, codexIdentity, isWhitespaceFreeId, readCodexAuthStable, type CodexAuthStableResult } from '../codex-auth';
import { withCodexSlotLocks } from '../codex-consume';
import {
  classifyCodexSlotItem,
  codexLoginSuperseded,
  readCodexSlotItem,
  repairCodexSlot,
  type CodexRepairRefusal,
  type CodexRepairResult,
  type CodexSlotItemState,
} from '../codex-repair';
import { codexRecoveryFenceState, type CodexRecoveryFenceState } from '../codex-switch';
import { codexSwitchJournalDir } from '../codex-switch-journal';
import { platformKeychain, type KeychainBackend } from '../keychain';
import { assertAdmitted, assertAdmittedInConnection } from '../lifecycle';
import type { CommandContext, CommandDefinition } from '../registry';
import { openStore, openStoreConnection } from '../store';
import { resolveCodexAuthPath } from '../config';

export interface CodexRepairCommandDeps {
  keychain?: Pick<KeychainBackend, 'getSync' | 'setSync'>;
  readLive?: () => Promise<CodexAuthStableResult>;
}

type Parsed = { mode: 'repair'; slotId: string } | { mode: 'check'; json: boolean };

function parse(args: string[]): Parsed | null {
  if (args[0] === '--check') {
    if (args.length === 1) return { mode: 'check', json: false };
    return args.length === 2 && args[1] === '--json' ? { mode: 'check', json: true } : null;
  }
  const [slotId] = args;
  return args.length === 1 && isWhitespaceFreeId(slotId) && !slotId.startsWith('-') ? { mode: 'repair', slotId } : null;
}

const SUPERSEDED = 'the live Codex login is an older login of this account that QLB already replaced or sent; log in to Codex again (codex login)';

const REFUSAL_GUIDANCE: Record<CodexRepairRefusal, string> = {
  'slot-not-found': 'no managed Codex slot has that id; add the account with qlb codex add',
  'slot-present': 'the Keychain item is valid and at the recorded head; nothing to repair',
  'slot-diverged': 'the Keychain item is a valid login at another fingerprint; it is not repairable here',
  'slot-unreadable': 'the Keychain could not be read (locked, or its helper failed); retry',
  'live-not-slot': 'log in to Codex as this account (codex login), then rerun',
  'live-superseded': `${SUPERSEDED}, then rerun`,
  'slot-changed': 'the Keychain item changed during the repair; nothing was written; rerun',
};

type LiveLogin = 'slot' | 'superseded' | 'other';

function checkAdvice(state: CodexSlotItemState, slotId: string, live: LiveLogin, refused: string | null): string {
  switch (state) {
    case 'missing':
    case 'malformed':
      if (refused !== null) return `qlb codex repair is refused in this phase (${refused})`;
      if (live === 'superseded') return `${SUPERSEDED}, then run qlb codex repair ${slotId}`;
      return live === 'slot'
        ? `the live Codex login is this account: run qlb codex repair ${slotId}`
        : `log in to Codex as this account first (codex login), then run qlb codex repair ${slotId}`;
    case 'unreadable':
      return 'retry; the Keychain is locked or its helper failed';
    case 'present':
      return 'nothing to repair';
    case 'diverged':
      return 'a valid login of this account at another fingerprint; no qlb command resolves this yet, so leave the item as it is';
    case 'no-slot':
      return 'add the account with qlb codex add';
  }
}

function fenceLine(reason: string): string {
  return `switch recovery is fenced (${reason}); run qlb codex latch clear to re-check it`;
}

async function check(json: boolean, ctx: CommandContext, keychain: Pick<KeychainBackend, 'getSync'>, readLive: () => Promise<CodexAuthStableResult>): Promise<number> {
  if (!existsSync(ctx.config.dbPath)) {
    ctx.stdout(json ? JSON.stringify({ slots: [], fence: null }) : 'no managed Codex slots');
    return 0;
  }
  const live = await readLive();
  const db = openStoreConnection(ctx.config.dbPath, true);
  const liveId = live.status === 'ok' ? codexIdentity(live.doc) : null;
  let rows: Array<{ slotId: string; fingerprint: string | null }>;
  let liveSuperseded = false;
  let fence: CodexRecoveryFenceState;
  let refused: string | null;
  try {
    const admission = assertAdmittedInConnection(db, 'codex-repair');
    refused = admission.ok ? null : `${admission.code}`;
    rows = db.prepare('SELECT account_id AS slotId, fingerprint FROM codex_slots WHERE archived_at IS NULL ORDER BY account_id')
      .all() as typeof rows;
    const liveRow = rows.find(({ slotId }) => slotId === liveId);
    if (live.status === 'ok' && liveRow !== undefined) {
      const liveFp = codexFingerprint(live.doc);
      liveSuperseded = liveFp !== liveRow.fingerprint && codexLoginSuperseded(db, liveRow.slotId, liveFp);
    }
    const configRow = (key: string) => db.prepare('SELECT value FROM config WHERE key = ?').get(key) as { value: string | null } | undefined;
    fence = codexRecoveryFenceState(codexSwitchJournalDir({ env: ctx.env }), {
      getConfig: (key) => configRow(key)?.value ?? null,
      hasConfig: (key) => configRow(key) !== undefined,
    });
  } finally {
    db.close();
  }
  const slots = rows.map(({ slotId, fingerprint }) => {
    const state = classifyCodexSlotItem(slotId, { fingerprint }, readCodexSlotItem(keychain, slotId));
    const login: LiveLogin = liveId !== slotId ? 'other' : liveSuperseded ? 'superseded' : 'slot';
    return { slotId, state, advice: checkAdvice(state, slotId, login, refused) };
  });
  const fenceReason = fence.state === 'fenced' ? fence.reason : null;
  if (json) {
    ctx.stdout(JSON.stringify({ slots, fence: fenceReason }));
  } else {
    for (const slot of slots) ctx.stdout(`${slot.slotId} ${slot.state} → ${slot.advice}`);
    if (fenceReason !== null) ctx.stdout(fenceLine(fenceReason));
  }
  if (slots.some((slot) => slot.state === 'unreadable')) return 1;
  return slots.every((slot) => slot.state === 'present') ? 0 : 3;
}

async function repair(slotId: string, ctx: CommandContext, keychain: Pick<KeychainBackend, 'getSync' | 'setSync'>, readLive: () => Promise<CodexAuthStableResult>): Promise<number> {
  const store = openStore(ctx.config.dbPath);
  try {
    const admission = assertAdmitted(store, 'codex-repair');
    if (!admission.ok) {
      ctx.stderr(`codex repair refused: ${admission.code}`);
      return 3;
    }
    let result: CodexRepairResult;
    try {
      result = await repairCodexSlot(slotId, {
        dbPath: store.dbPath,
        keychain,
        now: Date.now,
        readLive,
        withLocks: (id, fn) => withCodexSlotLocks(store.dbPath, id, { home: ctx.home, env: ctx.env }, fn),
      });
    } catch (error) {
      ctx.stderr(error instanceof ClaudeCodeLockTimeout
        ? 'codex repair refused: codex-lock-busy; retry'
        : 'codex repair failed before it finished; run qlb codex repair --check, then rerun');
      return 1;
    }
    if (!result.ok) {
      ctx.stderr(`codex repair refused: ${result.refusal}; ${REFUSAL_GUIDANCE[result.refusal]}`);
      return result.refusal === 'slot-unreadable' ? 1 : 3;
    }
    ctx.stdout(`repaired ${slotId} from the live Codex login`);
    const fence = codexRecoveryFenceState(codexSwitchJournalDir({ env: ctx.env }), store);
    if (fence.state === 'fenced') ctx.stdout(fenceLine(fence.reason));
    return 0;
  } finally {
    store.close();
  }
}

export async function runCodexRepairCommand(args: string[], ctx: CommandContext, deps: CodexRepairCommandDeps = {}): Promise<number> {
  const parsed = parse(args);
  if (!parsed) {
    ctx.stderr('usage: qlb codex repair <slot-id> | qlb codex repair --check [--json]');
    return 2;
  }
  const keychain = deps.keychain ?? platformKeychain;
  const readLive = deps.readLive ?? (() => readCodexAuthStable(resolveCodexAuthPath(ctx.env, ctx.config)));
  return parsed.mode === 'check' ? check(parsed.json, ctx, keychain, readLive) : repair(parsed.slotId, ctx, keychain, readLive);
}

const command: CommandDefinition = { name: 'codex repair', execute: runCodexRepairCommand };
export default command;
