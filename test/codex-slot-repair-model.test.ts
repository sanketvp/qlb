import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { codexFingerprint, codexIdentity, type CodexAuthStableResult } from '../src/codex-auth';
import { repairCodexSlot, type CodexRepairCheckpoint } from '../src/codex-repair';
import { importActiveCodexSlot } from '../src/codex-slots';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { openStore } from '../src/store';
import { codexDocument } from '../test-support/codex-documents';

type ModelItem =
  | { kind: 'missing' }
  | { kind: 'malformed'; bytes: number }
  | { kind: 'unreadable' }
  | { kind: 'valid'; fp: number; own: boolean };
type ModelLive = { fp: number; own: boolean } | null;
type Crash = 'none' | 'interfere' | 'lock-lost-before-commit' | 'lock-lost-before-set' | 'set-throws-before' | 'set-throws-after';
type ModelState = { head: number; rowPrev: number | null; item: ModelItem; audit: number };
type Run = { outcome: string; state: ModelState };
type Case = { input: { row: boolean; item: ModelItem; live: ModelLive; crash: Crash }; expected: { run: Run; rerun: Run } };

const cases = JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/codex-slot-repair-model-cases.json'), 'utf8')) as Case[];

const SLOT = 's:account';
const SERVICE = qlbKeychainService('openai-codex', SLOT);
const PREVIOUS = 'previous-item-bytes';
const document = (fp: number, own: boolean) => codexDocument(own ? 's' : 'other', `refresh-${fp}`);
const MODEL_FPS = [1, 2, 3, 4, 6, 9];
const fingerprintOf = (fp: number) => codexFingerprint(document(fp, true));
const modelFp = (fingerprint: string) => MODEL_FPS.find((fp) => fingerprintOf(fp) === fingerprint)!;

function itemBytes(item: ModelItem): string | undefined {
  if (item.kind === 'malformed') return `malformed-${item.bytes}`;
  if (item.kind === 'valid') return JSON.stringify(document(item.fp, item.own));
  return undefined;
}

function disturbed(item: ModelItem): string {
  return item.kind === 'malformed' ? `malformed-${item.bytes + 1}` : 'malformed-0';
}

class CaseKeychain extends MockKeychain {
  unreadable = false;
  setCrash: 'before' | 'after' | null = null;
  readonly writes: string[] = [];

  override getSync(service: string, account: string): string {
    if (this.unreadable && service === SERVICE) throw new Error('keychain helper failed');
    return super.getSync(service, account);
  }

  override setSync(service: string, account: string, value: string): void {
    this.writes.push(service);
    if (this.setCrash === 'before') throw new Error('keychain write failed');
    super.setSync(service, account, value);
    if (this.setCrash === 'after') throw new Error('keychain write failed');
  }

  place(service: string, value: string | undefined): void {
    if (value === undefined) {
      try { super.deleteSync(service, QLB_KEYCHAIN_ACCOUNT); } catch {}
    } else {
      super.setSync(service, QLB_KEYCHAIN_ACCOUNT, value);
    }
  }
}

function observedItem(keychain: CaseKeychain): ModelItem {
  if (keychain.unreadable) return { kind: 'unreadable' };
  let text: string;
  try { text = keychain.getSync(SERVICE, QLB_KEYCHAIN_ACCOUNT); } catch { return { kind: 'missing' }; }
  if (text.startsWith('malformed-')) return { kind: 'malformed', bytes: Number(text.slice('malformed-'.length)) };
  const doc = JSON.parse(text) as ReturnType<typeof document>;
  return { kind: 'valid', fp: modelFp(codexFingerprint(doc)), own: codexIdentity(doc) === SLOT };
}

function observedState(dbPath: string, keychain: CaseKeychain): ModelState {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT fingerprint, prev_fingerprint FROM codex_slots WHERE account_id = ?').get(SLOT) as
      { fingerprint: string; prev_fingerprint: string | null };
    const audit = db.prepare("SELECT COUNT(*) AS count FROM lineage_log WHERE account_id = ? AND cause = 'slot-restore'").get(SLOT) as { count: number };
    const rowPrev = row.prev_fingerprint === null ? null : modelFp(row.prev_fingerprint);
    return { head: modelFp(row.fingerprint), rowPrev, item: observedItem(keychain), audit: audit.count };
  } finally { db.close(); }
}

function seed(root: string, input: Case['input']): { dbPath: string; keychain: CaseKeychain } {
  const dbPath = join(root, 'qlb.db');
  const keychain = new CaseKeychain();
  const store = openStore(dbPath);
  try { importActiveCodexSlot(document(1, true), { store, keychain, now: () => 1 }); } finally { store.close(); }
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE codex_slots SET prev_fingerprint = ?, archived_at = ? WHERE account_id = ?').run(fingerprintOf(9), input.row ? null : 2, SLOT);
    // The model's `spent := [4, 6]`: 4 has a held send, 6 a lineage row. The row's other end is 2, which is
    // never a live login, so 9 stays proven only by `prev_fingerprint`.
    db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(`codex.spend.${SLOT}.${fingerprintOf(4)}`, '1');
    db.prepare(`INSERT INTO lineage_log (ts, provider, account_id, from_fp, to_fp, cause, by, evidence)
      VALUES (1, 'openai-codex', ?, ?, ?, 'post', 'qlb-cli', 'post')`).run(SLOT, fingerprintOf(6), fingerprintOf(2));
  } finally { db.close(); }
  keychain.place(SERVICE, itemBytes(input.item));
  keychain.place(`${SERVICE}:prev`, PREVIOUS);
  keychain.unreadable = input.item.kind === 'unreadable';
  keychain.writes.length = 0;
  return { dbPath, keychain };
}

async function runOnce(dbPath: string, keychain: CaseKeychain, input: Case['input'], crash: Crash): Promise<string> {
  let lockLost = false;
  keychain.setCrash = crash === 'set-throws-before' ? 'before' : crash === 'set-throws-after' ? 'after' : null;
  const live = input.live;
  const readLive = async (): Promise<CodexAuthStableResult> =>
    live === null ? { status: 'missing' } : { status: 'ok', doc: document(live.fp, live.own) };
  const checkpoint = (point: CodexRepairCheckpoint): void => {
    if (point === 'recheck' && crash === 'interfere') keychain.place(SERVICE, disturbed(observedItem(keychain)));
    if (point === 'commit' && crash === 'lock-lost-before-commit') lockLost = true;
    if (point === 'set' && crash === 'lock-lost-before-set') lockLost = true;
  };
  try {
    const result = await repairCodexSlot(SLOT, {
      dbPath, keychain, readLive, now: () => 5, checkpoint,
      withLocks: (_slotId, fn) => fn(() => { if (lockLost) throw new Error('lock lost'); }),
    });
    return result.ok ? 'repaired' : result.refusal;
  } catch {
    return 'failed';
  } finally {
    keychain.setCrash = null;
  }
}

test('every Lean case replays through repairCodexSlot', async () => {
  assert.equal(cases.length, 32);
  const root = mkdtempSync(join(tmpdir(), 'qlb-codex-slot-repair-model-'));
  try {
    for (const [index, { input, expected }] of cases.entries()) {
      const caseRoot = mkdtempSync(join(root, `case-${index}-`));
      const { dbPath, keychain } = seed(caseRoot, input);
      const label = JSON.stringify(input);

      const outcome = await runOnce(dbPath, keychain, input, input.crash);
      assert.deepEqual({ outcome, state: observedState(dbPath, keychain) }, expected.run, label);
      assert.ok(keychain.writes.every((service) => service === SERVICE), label);
      assert.equal(keychain.getSync(`${SERVICE}:prev`, QLB_KEYCHAIN_ACCOUNT), PREVIOUS, label);

      const rerun = await runOnce(dbPath, keychain, input, 'none');
      assert.deepEqual({ outcome: rerun, state: observedState(dbPath, keychain) }, expected.rerun, `${label} rerun`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
