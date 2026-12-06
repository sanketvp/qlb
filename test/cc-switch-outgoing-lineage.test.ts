import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { credentialFingerprint } from '../src/anthropic-oauth';
import { addClaudeLogin } from '../src/cc-add';
import { claudePaths } from '../src/cc-paths';
import { ClaudeSlots, SqliteClaudeSlotRepository } from '../src/cc-slots';
import { switchClaude, type SwitchClaudeInput } from '../src/cc-switch';
import { makeProductionSwitchDeps } from '../src/commands/switch-anthropic';
import { defaultConfig } from '../src/config';
import { doctorQlb } from '../src/diagnostics';
import { beginCutover } from '../src/lifecycle';
import { MockKeychain, platformKeychain, qlbKeychainService, QLB_KEYCHAIN_ACCOUNT } from '../src/keychain';
import { macosKeychainAccountName } from '../src/keychain-allowlist';
import { openStore } from '../src/store';
import { credential } from '../test-support/claude-fixtures';

const NOW = 1_700_000_000_000;
const OUTGOING = 'outgoing-lineage-a';
const TARGET = 'outgoing-lineage-b';
const identity = { [OUTGOING]: { email: 'a@example.test', org: 'org-a' }, [TARGET]: { email: 'b@example.test', org: 'org-b' } };
const AWAY_AND_BACK: SwitchClaudeInput[] = [{ to: TARGET, trigger: 'manual' }, { to: OUTGOING, trigger: 'manual' }];

interface Scenario {
  slotHistory: string[];
  crashedWrite?: { keychainSlot: string; spendRecorded?: boolean };
  keychainSlotMissing?: boolean;
  recordedEdges?: [string, string][];
  outgoingReadAtStep5?: { fails: true } | { thenSlotBecomes: string };
  replaceWithLiveAfterFirst?: true;
  doctor?: 'claude:outgoing-lineage' | 'claude:outgoing-identity';
  live: string;
  accepted: string[];
  profile: 'own' | 'unavailable';
  switches?: SwitchClaudeInput[];
}

function refreshTokenOf(blob: string): string {
  return (JSON.parse(blob) as { claudeAiOauth: { refreshToken: string } }).claudeAiOauth.refreshToken;
}

function oauthOf(blob: string): { accessToken: string } {
  return (JSON.parse(blob) as { claudeAiOauth: { accessToken: string } }).claudeAiOauth;
}

async function runSwitches(scenario: Scenario) {
  const home = mkdtempSync(join(tmpdir(), 'qlb-switch-outgoing-'));
  const env = { QLB_TEST_MODE: '1', QLB_HOME: home, HOME: home, USER: macosKeychainAccountName() };
  const dbPath = join(home, 'qlb.db');
  const paths = claudePaths({ home, env });
  const liveItem = [paths.keychainService, macosKeychainAccountName(env)] as const;
  const context = { env, home, config: { ...defaultConfig(home), dbPath } } as never;
  const store = openStore(dbPath);
  const posted: string[] = [];
  const warnings: string[] = [];
  let issued = 0;
  let attempt = 0;
  const reply = (status: number, body: unknown) => ({ status, headers: new Headers(), text: async () => JSON.stringify(body) });
  const fetchFn = async (url: string, init: { body?: string; headers: Record<string, string> }) => {
    if (new URL(url).pathname.endsWith('/oauth/token')) {
      const token = (JSON.parse(init.body ?? '{}') as { refresh_token: string }).refresh_token;
      posted.push(token);
      if (!scenario.accepted.includes(token)) return reply(400, { error: 'invalid_grant' });
      issued += 1;
      scenario.accepted.push(`issued-${issued}`);
      return reply(200, { access_token: `issued-access-${issued}`, refresh_token: `issued-${issued}`, expires_in: 3600 });
    }
    if (scenario.profile === 'own' && init.headers.Authorization === `Bearer ${oauthOf(scenario.live).accessToken}`) {
      return reply(200, { account: { uuid: OUTGOING, email: identity[OUTGOING].email }, organization: { uuid: identity[OUTGOING].org } });
    }
    return reply(500, {});
  };

  const outgoingDoctorRow = async () => (await doctorQlb({ ...defaultConfig(home), dbPath }, {
    command: () => '', hostCommand: () => '', keychain: new MockKeychain(), piProcessList: () => '', cswapAgentStatus: () => 'not-loaded', cswapProcesses: () => [],
  })).checks.find((row) => row.name === scenario.doctor);
  let doctorBeforeReplace;

  let setupNow = NOW - 60_000;
  const setupRepository = SqliteClaudeSlotRepository.open(dbPath);
  const slots = new ClaudeSlots({ backend: platformKeychain, repository: setupRepository, stashDir: join(home, '.qlb', 'unclaimed'), now: () => setupNow });
  try {
    const [first, ...refreshed] = scenario.slotHistory;
    for (const [accountId, blob] of [[OUTGOING, first], [TARGET, credential('target', { expiresAt: NOW + 2 * 60 * 60_000 })]] as const) {
      const oauthAccount = { accountUuid: accountId, emailAddress: identity[accountId].email, organizationUuid: identity[accountId].org };
      await slots.createSlot({ accountId, credential: blob, email: identity[accountId].email, orgUuid: identity[accountId].org, configJson: JSON.stringify({ oauthAccount }), source: 'fixture' });
      if (accountId === OUTGOING) {
        mkdirSync(paths.configHome, { recursive: true });
        writeFileSync(paths.globalConfigPath, JSON.stringify({ oauthAccount }));
      }
    }
    for (const blob of refreshed) await slots.writeSlot(OUTGOING, blob, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
    if (scenario.crashedWrite) {
      const recorded = scenario.slotHistory.at(-1)!;
      if (scenario.crashedWrite.spendRecorded) await slots.beginSpend(OUTGOING, credentialFingerprint(recorded)!, NOW);
      await platformKeychain.set(qlbKeychainService('anthropic', `${OUTGOING}:prev`), QLB_KEYCHAIN_ACCOUNT, recorded);
      await platformKeychain.set(qlbKeychainService('anthropic', OUTGOING), QLB_KEYCHAIN_ACCOUNT, scenario.crashedWrite.keychainSlot);
    }
    if (scenario.keychainSlotMissing) await platformKeychain.delete(qlbKeychainService('anthropic', OUTGOING), QLB_KEYCHAIN_ACCOUNT);
    for (const [from, to] of scenario.recordedEdges ?? []) {
      store.recordLineage({ ts: NOW, provider: 'anthropic', accountId: OUTGOING, fromFp: credentialFingerprint(from), toFp: credentialFingerprint(to)!, cause: 'post', by: 'qlb-cli', evidence: 'post' });
    }
    store.setActiveLogin('anthropic', OUTGOING, 'fixture', NOW);
    await platformKeychain.set(...liveItem, scenario.live);

    const results = [];
    let slotAfterFirst: string | null = null;
    let liveAfterFirst: string | null = null;
    for (const input of scenario.switches ?? AWAY_AND_BACK) {
      const resources = await makeProductionSwitchDeps({ processLstart: async () => '', now: () => NOW, fetchFn, randomUUID: () => `attempt-${++attempt}` }, context, store, (message) => warnings.push(message));
      const step5Read = results.length === 0 ? scenario.outgoingReadAtStep5 : undefined;
      let armed = false;
      if (step5Read) {
        const switchSlots = resources.deps.slots;
        const readSlot = switchSlots.readSlot.bind(switchSlots);
        switchSlots.readSlot = async (accountId, options) => {
          if (!armed || accountId !== OUTGOING) return readSlot(accountId, options);
          armed = false;
          if ('fails' in step5Read) throw new Error('keychain get failed: transient');
          const read = readSlot(accountId, options);
          await read.catch(() => undefined);
          await slots.writeSlot(OUTGOING, step5Read.thenSlotBecomes, { cause: 'post', by: 'qlb-cli', evidence: 'post' });
          return read;
        };
      }
      try {
        results.push(await switchClaude({ ...resources.deps, afterSwitch: undefined, hooks: { afterStep4: () => { armed = true; } } }, input));
      } finally {
        resources.close?.();
      }
      if (slotAfterFirst === null) {
        slotAfterFirst = (await slots.readSlot(OUTGOING, { fresh: true })).credential;
        liveAfterFirst = await platformKeychain.get(...liveItem);
        if (scenario.replaceWithLiveAfterFirst) {
          beginCutover(store, NOW);
          if (scenario.doctor) doctorBeforeReplace = await outgoingDoctorRow();
          setupNow = NOW + 60_000;
          const oauthAccount = { accountUuid: OUTGOING, emailAddress: identity[OUTGOING].email, organizationUuid: identity[OUTGOING].org };
          await addClaudeLogin({ credential: liveAfterFirst!, config: { oauthAccount }, replace: OUTGOING, slots });
        }
      }
    }
    const doctorAfter = scenario.doctor ? await outgoingDoctorRow() : undefined;
    return { doctorBeforeReplace, doctorAfter, results, last: results.at(-1)!, slotAfterFirst, liveAfterFirst, activeAfter: store.getActiveLogin('anthropic')?.accountId, posted, warnings, live: (await platformKeychain.get(...liveItem))!, dead: slots.getSlot(OUTGOING)?.dead };
  } finally {
    for (const accountId of [OUTGOING, TARGET]) await slots.deleteSlot(accountId).catch(() => undefined);
    await platformKeychain.delete(...liveItem).catch(() => undefined);
    setupRepository.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe('qlb switch adopts the outgoing live login by lineage, not by expiry (SAN-264)', () => {
  const predecessor = credential('predecessor', { expiresAt: NOW + 30_000 });
  const successor = credential('successor', { expiresAt: NOW + 10_000 });
  const good = credential('good', { expiresAt: NOW + 10_000 });
  const stale = credential('stale', { expiresAt: NOW + 10_000 });

  for (const profile of ['own', 'unavailable'] as const) {
    it(`keeps the slot's successor over a spent live predecessor that expires later (profile ${profile})`, async () => {
      const run = await runSwitches({ slotHistory: [predecessor, successor], live: predecessor, accepted: [refreshTokenOf(successor)], profile });
      assert.equal(run.results[0].outcome, 'ok');
      assert.deepEqual(run.posted, [refreshTokenOf(successor)]);
      assert.deepEqual([run.last.outcome, run.last.reason, run.dead], ['ok', undefined, false]);
      assert.equal(run.slotAfterFirst, successor);
    });
  }

  it('keeps the successor when Claude Code rewrote only the metadata of the spent predecessor', async () => {
    const rewritten = JSON.stringify({ ...JSON.parse(predecessor), mcpOAuth: { server: 'rewritten' } });
    const run = await runSwitches({ slotHistory: [predecessor, successor], live: rewritten, accepted: [refreshTokenOf(successor)], profile: 'own' });
    assert.deepEqual(run.posted, [refreshTokenOf(successor)]);
    assert.deepEqual([run.last.outcome, run.last.reason, run.dead], ['ok', undefined, false]);
    assert.equal(run.slotAfterFirst, successor);
  });

  it('keeps a Keychain copy that the lineage log records as the live login\'s successor', async () => {
    const run = await runSwitches({ slotHistory: [predecessor], crashedWrite: { keychainSlot: successor }, recordedEdges: [[predecessor, successor]], live: predecessor, accepted: [refreshTokenOf(successor)], profile: 'own' });
    assert.deepEqual(run.posted, [refreshTokenOf(successor)]);
    assert.deepEqual([run.last.outcome, run.last.reason, run.dead], ['ok', undefined, false]);
    assert.equal(run.slotAfterFirst, successor);
    assert.deepEqual(run.warnings, []);
  });

  const unordered: [string, Scenario][] = [
    ['a refresh successor a crash left only in the Keychain slot (spend recorded)', { slotHistory: [predecessor], crashedWrite: { keychainSlot: successor, spendRecorded: true }, live: predecessor, accepted: [refreshTokenOf(successor)], profile: 'own' }],
    ['a refresh successor a crash left only in the Keychain slot (spend not recorded)', { slotHistory: [predecessor], crashedWrite: { keychainSlot: successor }, live: predecessor, accepted: [refreshTokenOf(successor)], profile: 'own' }],
    ['a copy the lineage log records in both orders', { slotHistory: [predecessor], crashedWrite: { keychainSlot: successor }, recordedEdges: [[predecessor, successor], [successor, predecessor]], live: predecessor, accepted: [refreshTokenOf(successor)], profile: 'own' }],
    ['a spent login interleaved claude add --replace runs left in the Keychain slot', { slotHistory: [good], crashedWrite: { keychainSlot: stale }, live: good, accepted: [refreshTokenOf(good)], profile: 'own' }],
  ];
  for (const [name, scenario] of unordered) {
    it(`refuses the switch before any write when no lineage orders the live login against ${name}`, async () => {
      const keychainSlot = scenario.crashedWrite!.keychainSlot;
      const run = await runSwitches({ ...scenario, switches: [{ to: TARGET, trigger: 'manual' }] });
      assert.deepEqual([run.last.outcome, run.last.reason, run.last.exitCode], ['refused', 'outgoing-lineage-unknown', 3]);
      assert.deepEqual(run.posted, []);
      assert.equal(run.liveAfterFirst, scenario.live);
      assert.equal(run.slotAfterFirst, keychainSlot);
      assert.equal(run.activeAfter, OUTGOING);
      const remedy = run.warnings.filter((warning) => warning.includes(OUTGOING) && warning.includes(`qlb claude add --replace ${OUTGOING}`));
      assert.equal(remedy.length, 1);
    });
  }

  it('switches away and back from the unchanged live login once claude add --replace records it', async () => {
    const run = await runSwitches({
      slotHistory: [good], crashedWrite: { keychainSlot: stale }, live: good, accepted: [refreshTokenOf(good)], profile: 'own',
      replaceWithLiveAfterFirst: true, switches: [{ to: TARGET, trigger: 'manual' }, ...AWAY_AND_BACK],
    });
    assert.deepEqual(run.results.map((result) => [result.outcome, result.reason]), [['refused', 'outgoing-lineage-unknown'], ['ok', undefined], ['ok', undefined]]);
    assert.deepEqual(run.posted, [refreshTokenOf(good)]);
    assert.equal(run.dead, false);
  });

  it('qlb doctor names the account a refused switch left unordered, with its remedy, until claude add --replace records it', async () => {
    const run = await runSwitches({
      slotHistory: [good], crashedWrite: { keychainSlot: stale }, live: good, accepted: [refreshTokenOf(good)], profile: 'own',
      replaceWithLiveAfterFirst: true, doctor: 'claude:outgoing-lineage', switches: [{ to: TARGET, trigger: 'manual' }],
    });
    assert.equal(run.last.reason, 'outgoing-lineage-unknown');
    assert.equal(run.doctorBeforeReplace?.level, 'WARN');
    assert.match(run.doctorBeforeReplace?.message ?? '', new RegExp(`qlb claude add --replace ${OUTGOING}`));
    assert.equal(run.doctorAfter?.level, 'PASS');
  });

  for (const [name, unusable] of [['no tokens', '{"claudeAiOauth":{}}'], ['truncated bytes', predecessor.slice(0, 40)]] as const) {
    it(`adopts the live login over a Keychain slot copy with ${name}`, async () => {
      const run = await runSwitches({ slotHistory: [predecessor], crashedWrite: { keychainSlot: unusable }, live: predecessor, accepted: [refreshTokenOf(predecessor)], profile: 'own' });
      assert.equal(run.slotAfterFirst, predecessor);
      assert.deepEqual(run.posted, [refreshTokenOf(predecessor)]);
      assert.deepEqual([run.last.outcome, run.last.reason, run.dead], ['ok', undefined, false]);
    });
  }

  for (const profile of ['own', 'unavailable'] as const) {
    it(`adopts the live successor over a spent predecessor a crashed claude add --replace left in the Keychain slot (profile ${profile})`, async () => {
      const run = await runSwitches({ slotHistory: [predecessor, successor], crashedWrite: { keychainSlot: predecessor }, live: successor, accepted: [refreshTokenOf(successor)], profile });
      assert.equal(run.slotAfterFirst, successor);
      assert.deepEqual(run.posted, [refreshTokenOf(successor)]);
      assert.deepEqual([run.last.outcome, run.last.reason, run.dead], ['ok', undefined, false]);
    });
  }

  it('fails the switch and keeps both logins when the outgoing slot cannot be read at step 5', async () => {
    const run = await runSwitches({
      slotHistory: [predecessor], crashedWrite: { keychainSlot: successor }, outgoingReadAtStep5: { fails: true },
      live: predecessor, accepted: [], profile: 'own', switches: [{ to: TARGET, trigger: 'manual' }],
    });
    assert.deepEqual([run.last.outcome, run.last.reason], ['failed', 'outgoing-backup-failed']);
    assert.equal(run.slotAfterFirst, successor);
    assert.equal(run.live, predecessor);
  });

  it('fails the switch on an unreadable outgoing slot even when the live login is a recorded predecessor', async () => {
    const run = await runSwitches({
      slotHistory: [predecessor, successor], outgoingReadAtStep5: { fails: true },
      live: predecessor, accepted: [], profile: 'own', switches: [{ to: TARGET, trigger: 'manual' }],
    });
    assert.deepEqual([run.last.outcome, run.last.reason], ['failed', 'outgoing-backup-failed']);
    assert.equal(run.slotAfterFirst, successor);
  });

  for (const profile of ['own', 'unavailable'] as const) {
    it(`adopts the live login into an outgoing slot whose Keychain item is missing (profile ${profile})`, async () => {
      const run = await runSwitches({ slotHistory: [predecessor], keychainSlotMissing: true, live: predecessor, accepted: [refreshTokenOf(predecessor)], profile });
      assert.equal(run.results[0].outcome, 'ok');
      assert.equal(run.slotAfterFirst, predecessor);
      assert.deepEqual(run.posted, [refreshTokenOf(predecessor)]);
      assert.equal(run.last.outcome, 'ok');
    });
  }

  it('fails the switch when a missing outgoing Keychain item appears between the step-5 read and the adoption write', async () => {
    const run = await runSwitches({
      slotHistory: [predecessor], keychainSlotMissing: true, outgoingReadAtStep5: { thenSlotBecomes: successor },
      live: predecessor, accepted: [], profile: 'own', switches: [{ to: TARGET, trigger: 'manual' }],
    });
    assert.deepEqual([run.last.outcome, run.last.reason], ['failed', 'outgoing-backup-failed']);
    assert.equal(run.slotAfterFirst, successor);
    assert.equal(run.live, predecessor);
  });

  it('fails the switch when the outgoing slot changes between the step-5 read and the adoption write', async () => {
    const older = credential('same', { accessToken: 'access-older', expiresAt: NOW + 30 * 60_000 });
    const newer = credential('same', { accessToken: 'access-newer', expiresAt: NOW + 60 * 60_000 });
    const run = await runSwitches({
      slotHistory: [older], outgoingReadAtStep5: { thenSlotBecomes: successor },
      live: newer, accepted: [], profile: 'own', switches: [{ to: TARGET, trigger: 'manual' }],
    });
    assert.deepEqual([run.last.outcome, run.last.reason], ['failed', 'outgoing-backup-failed']);
    assert.equal(run.slotAfterFirst, successor);
    assert.equal(run.live, newer);
  });

  it('republishes the slot\'s successor, not the spent live predecessor', async () => {
    const run = await runSwitches({
      slotHistory: [predecessor, successor], live: predecessor, accepted: [], profile: 'own',
      switches: [{ to: OUTGOING, trigger: 'manual', republish: true }],
    });
    assert.equal(run.last.outcome, 'ok');
    assert.deepEqual(oauthOf(run.live), oauthOf(successor));
    assert.equal(run.slotAfterFirst, successor);
  });

  it('adopts a rotated live successor that expires sooner than the slot (profile own)', async () => {
    const old = credential('old', { expiresAt: NOW + 30_000 });
    const rotated = credential('rotated', { expiresAt: NOW + 10_000 });
    const run = await runSwitches({ slotHistory: [old], live: rotated, accepted: [refreshTokenOf(rotated)], profile: 'own' });
    assert.equal(run.slotAfterFirst, rotated);
    assert.deepEqual(run.posted, [refreshTokenOf(rotated)]);
    assert.equal(run.last.outcome, 'ok');
  });

  it('refuses a rotated live login with no profile and no lineage edge, changing neither login (SAN-274)', async () => {
    const old = credential('old', { expiresAt: NOW + 30_000 });
    const rotated = credential('rotated', { expiresAt: NOW + 10_000 });
    const run = await runSwitches({ slotHistory: [old], live: rotated, accepted: [refreshTokenOf(rotated)], profile: 'unavailable', switches: [{ to: TARGET, trigger: 'manual' }] });
    assert.deepEqual([run.last.outcome, run.last.reason, run.last.exitCode], ['refused', 'outgoing-identity-unknown', 3]);
    assert.equal(run.slotAfterFirst, old);
    assert.equal(run.live, rotated);
    assert.deepEqual(run.posted, []);
  });

  it('qlb doctor names the account a refused switch could not attribute, with its remedy, until claude add --replace records it', async () => {
    const old = credential('old', { expiresAt: NOW + 30_000 });
    const rotated = credential('rotated', { expiresAt: NOW + 10_000 });
    const run = await runSwitches({
      slotHistory: [old], live: rotated, accepted: [refreshTokenOf(rotated)], profile: 'unavailable',
      replaceWithLiveAfterFirst: true, doctor: 'claude:outgoing-identity', switches: [{ to: TARGET, trigger: 'manual' }],
    });
    assert.equal(run.last.reason, 'outgoing-identity-unknown');
    assert.equal(run.doctorBeforeReplace?.level, 'WARN');
    assert.match(run.doctorBeforeReplace?.message ?? '', new RegExp(`qlb claude add --replace ${OUTGOING}; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command$`));
    assert.equal(run.doctorAfter?.level, 'PASS');
  });

  it('adopts a live login the lineage log records as the slot\'s successor when the profile is unavailable', async () => {
    const old = credential('old', { expiresAt: NOW + 30_000 });
    const rotated = credential('rotated', { expiresAt: NOW + 10_000 });
    const run = await runSwitches({ slotHistory: [old], recordedEdges: [[old, rotated]], live: rotated, accepted: [refreshTokenOf(rotated)], profile: 'unavailable', switches: [{ to: TARGET, trigger: 'manual' }] });
    assert.deepEqual([run.last.outcome, run.last.outgoingKind], ['ok', 'unresolved']);
    assert.equal(run.slotAfterFirst, rotated);
    assert.deepEqual(run.posted, []);
  });

  const slotCopy = credential('same', { accessToken: 'access-slot', expiresAt: NOW + 2 * 60 * 60_000 });
  for (const [name, liveExpiry] of [['no expiry', undefined], ['an earlier expiry', NOW + 60 * 60_000], ['the same expiry', NOW + 2 * 60 * 60_000]] as const) {
    it(`keeps the slot over a live copy of the same refresh token with ${name}`, async () => {
      const live = credential('same', { accessToken: 'access-live', expiresAt: liveExpiry });
      const run = await runSwitches({ slotHistory: [slotCopy], live, accepted: [], profile: 'own' });
      assert.equal(run.slotAfterFirst, slotCopy);
      assert.equal(run.last.outcome, 'ok');
      assert.deepEqual(oauthOf(run.live), oauthOf(slotCopy));
    });
  }

  for (const [name, slotHistory] of [['expires later', [slotCopy]], ['has the only expiry', [credential('same', { accessToken: 'access-slot' })]]] as const) {
    it(`adopts a live copy of the same refresh token that ${name}`, async () => {
      const live = credential('same', { accessToken: 'access-live', expiresAt: NOW + 3 * 60 * 60_000 });
      const run = await runSwitches({ slotHistory: [...slotHistory], live, accepted: [], profile: 'own' });
      assert.equal(run.slotAfterFirst, live);
      assert.deepEqual(oauthOf(run.live), oauthOf(live));
    });
  }
});
