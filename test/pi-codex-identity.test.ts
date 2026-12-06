import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';

import { codexIdentity, type CodexAuthDocument } from '../src/codex-auth';
import { derivePiCodexIdentity } from '../src/pi-codex-observe';
import {
  ACCOUNT_A, ACCOUNT_B, PLACEHOLDER, SLOT_A, USER, accessToken, piCodexFixture, piEntry, writePiAuth,
} from '../test-support/pi-codex-fixtures';

describe('derivePiCodexIdentity (plan §3.1)', () => {
  const f = piCodexFixture();
  after(() => rmSync(f.root, { recursive: true, force: true }));

  function derive(entry: unknown): ReturnType<typeof derivePiCodexIdentity> {
    writePiAuth(f, entry);
    return derivePiCodexIdentity(f.piPath);
  }

  it('a native login gives the composite slot id', () => {
    assert.deepEqual(derive(piEntry(ACCOUNT_A)), { status: 'ok', slotId: SLOT_A });
  });

  it('a stored account id equal to the claim is attributable', () => {
    assert.deepEqual(derive(piEntry(ACCOUNT_A, ACCOUNT_A)), { status: 'ok', slotId: SLOT_A });
  });

  it('a stored account id disagreeing with the claim is unattributed and persists no slot', () => {
    assert.deepEqual(derive(piEntry(ACCOUNT_A, ACCOUNT_B)), { status: 'unattributed', slotId: null });
  });

  it('a missing claim takes the stored account id', () => {
    assert.deepEqual(derive(piEntry(undefined, ACCOUNT_A)), { status: 'ok', slotId: SLOT_A });
  });

  it('a missing claim with no stored account id is unattributed', () => {
    assert.deepEqual(derive(piEntry(undefined)), { status: 'unattributed', slotId: null });
  });

  it('the QLB placeholder entry is qlb-placeholder', () => {
    assert.deepEqual(derive(PLACEHOLDER), { status: 'qlb-placeholder', slotId: null });
  });

  it('no auth file, or no openai-codex entry, is no-pi-login', () => {
    assert.deepEqual(derive(undefined), { status: 'no-pi-login', slotId: null });
    assert.deepEqual(derivePiCodexIdentity(`${f.piPath}.absent`), { status: 'no-pi-login', slotId: null });
  });

  it('malformed auth, or an entry the reader rejects, is pi-auth-unreadable', () => {
    writeFileSync(f.piPath, '{not json');
    assert.deepEqual(derivePiCodexIdentity(f.piPath), { status: 'pi-auth-unreadable', slotId: null });
    assert.deepEqual(derive({ ...piEntry(ACCOUNT_A), refresh: '' }), { status: 'pi-auth-unreadable', slotId: null });
    assert.deepEqual(derive({ access: accessToken(ACCOUNT_A), refresh: 'r' }), { status: 'pi-auth-unreadable', slotId: null });
  });

  it('matches the Codex CLI identity of the same account', () => {
    const idToken = accessToken(ACCOUNT_A);
    const doc = { tokens: { id_token: idToken, access_token: 'a', refresh_token: 'r' } } as CodexAuthDocument;
    assert.equal(codexIdentity(doc), `${USER}:${ACCOUNT_A}`);
    assert.equal(derive(piEntry(ACCOUNT_A)).slotId, codexIdentity(doc));
  });
});
