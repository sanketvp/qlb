import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { dataProperty, isInstanceOf, redactError, redactEvent, redactJson, redactKeyValueText, redactSecrets } from '../src/redact';
import {
  AC41_BODY, AC41_FIXTURES, leakedFixtures, runAutoThrownTick, runDoctorClaudeActive, runDoctorJournalInProgress, runDoctorSwitchJournal,
  runDoctorUndoIncomplete, runDoctorUndoLineage, runDoctorUnpersistedToken, runPoll4xx, runReportCutover, runStatusHistory, runSwitchStep7,
  AC41_STASH_ID, runDoctorAutoParked, runDoctorLoginExpiry, runDoctorStrayTemps, runDoctorUnclaimed, runDoctorVersionDrift,
  runAutoDrillAbortBeginFailure, runAutoResumeDrillBegin, runImportReconcile, runJournalResolve, runLifecycleDrillDone, runSentinelsRecord, runSwitchJournalFields,
  runCutoverRemeasure, runUndoRecordDrill,
  type DoctorArtifacts,
} from './ac41-writer-scenarios';

const REDACTED = '[redacted]';
const AC41_INVENTORY_ROWS = 25;

function fingerprint(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const sk = 'sk-' + 'ant-' + 'a'.repeat(40);
const jwt = 'eyJ' + 'a'.repeat(12) + '.' + 'b'.repeat(24) + '.' + 'c'.repeat(24);
const unsignedJwt = 'eyJ' + 'a'.repeat(12) + '.' + 'b'.repeat(24) + '.';

function bearer(last: string): string {
  return 'Bearer ' + 'a'.repeat(24) + last;
}

describe('redaction', () => {
  it('redacts key-value diagnostic text without treating safe key prefixes as credentials', () => {
    const result = redactKeyValueText(`PASSWORD=hunter2\nAuthorization: Basic abc123\ncookie=session=xyz\n"refresh-token":"value"\n'client_secret': 'value'\npasswordless=keep token_count=5`, []);

    for (const secret of ['hunter2', 'Basic abc123', 'session=xyz', 'value']) assert.equal(result.includes(secret), false);
    assert.match(result, /passwordless=keep/);
    assert.match(result, /token_count=5/);
  });

  it('fails closed from a sensitive key through the end of its diagnostic line', () => {
    const cases = [
      ['stderr: password=hunter2 rest', 'stderr: password=[redacted]'],
      ['Cookie: session=abc; csrf=def', 'Cookie: [redacted]'],
      ['msg: api_key=abc; ok', 'msg: api_key=[redacted]'],
      ['password="hunter 2"', 'password=[redacted]'],
      ['token_ = hunter2', 'token_ = [redacted]'],
      ['api-key- : value', 'api-key- : [redacted]'],
      ['password=\nhunter2', 'password=\n[redacted]'],
      ['api-key- :\n value', 'api-key- :\n [redacted]'],
      ['token_count=5', 'token_count=5'],
      ['passwordless login', 'passwordless login'],
    ] as const;

    for (const [input, expected] of cases) assert.equal(redactKeyValueText(input, []), expected);
  });

  it('redacts a sensitive key PEM value through its matching end line', () => {
    const input = 'private_key:\n-----BEGIN PRIVATE KEY-----\nfixture-pem-body\n-----END PRIVATE KEY-----\nkind: safe';

    const result = redactKeyValueText(input, []);

    assert.equal(result, 'private_key:\n[redacted]\nkind: safe');
    assert.equal(result.includes('fixture-pem-body'), false);
  });

  it('redacts a sensitive key PEM value with CRLF line endings', () => {
    const input = 'private_key:\r\n-----BEGIN PRIVATE KEY-----\r\nfixture-pem-body\r\n-----END PRIVATE KEY-----\r\nkind: safe';

    const result = redactKeyValueText(input, []);

    assert.equal(result, 'private_key:\r\n[redacted]\r\nkind: safe');
    assert.equal(result.includes('fixture-pem-body'), false);
  });

  it('redacts PEM blocks without a sensitive key', () => {
    const input = 'before\n-----BEGIN CERTIFICATE-----\nfixture-pem-body\n-----END CERTIFICATE-----\nafter';

    const result = redactKeyValueText(input, []);

    assert.equal(result, 'before\n[redacted]\nafter');
    assert.equal(result.includes('fixture-pem-body'), false);
  });

  it('redacts an unterminated PEM block through the end of text', () => {
    const input = 'before\n-----BEGIN PRIVATE KEY-----\nfixture-pem-body';

    assert.equal(redactKeyValueText(input, []), 'before\n[redacted]');
  });

  it('redacts YAML block scalar values for sensitive keys', () => {
    const input = 'password: |\n  fixture-secret\n  continued-fixture\nkind: safe';

    const result = redactKeyValueText(input, []);

    assert.equal(result, 'password: [redacted]\nkind: safe');
    assert.equal(result.includes('fixture-secret'), false);
  });

  it('leaves an unrelated following key unchanged after a multiline sensitive value', () => {
    const input = 'token: >\n  fixture-secret\nkind: safe';

    assert.equal(redactKeyValueText(input, []), 'token: [redacted]\nkind: safe');
  });

  it('redacts block scalars for sensitive prefixed and dotted keys', () => {
    const cases = [
      ['db_password: |\n  fixture-secret\nkind: safe', 'db_password: [redacted]\nkind: safe'],
      ['spring.datasource.password: >\n  fixture-secret\nkind: safe', 'spring.datasource.password: [redacted]\nkind: safe'],
      ['"password": |\n  fixture-secret\nkind: safe', '"password": [redacted]\nkind: safe'],
    ] as const;

    for (const [input, expected] of cases) {
      const result = redactKeyValueText(input, []);
      assert.equal(result.includes('fixture-secret'), false);
      assert.equal(fingerprint(result), fingerprint(expected));
    }
  });

  it('redacts block scalars for sensitive YAML sequence-item keys', () => {
    const input = '- password: |\n    fixture-secret\n- kind: safe';
    const expected = '- password: [redacted]\n- kind: safe';
    const result = redactKeyValueText(input, []);

    assert.equal(result.includes('fixture-secret'), false);
    assert.equal(fingerprint(result), fingerprint(expected));
  });

  it('redacts indented continuation lines for sensitive YAML sequence-item keys', () => {
    const input = '- password:\n    first-fixture\n    second-fixture\n- kind: safe';
    const expected = '- password:\n    [redacted]\n- kind: safe';
    const result = redactKeyValueText(input, []);

    assert.equal(result.includes('first-fixture'), false);
    assert.equal(result.includes('second-fixture'), false);
    assert.equal(fingerprint(result), fingerprint(expected));
  });

  it('leaves non-sensitive YAML blocks unchanged', () => {
    const input = 'kind: |\n  safe block\nnext: safe';

    assert.equal(fingerprint(redactKeyValueText(input, [])), fingerprint(input));
  });

  it('redacts supplied secrets and their SHA-256 fingerprints', () => {
    const secret = 'fixture-' + 'secret-value';
    const result = redactSecrets(`token=${secret} fingerprint=${fingerprint(secret)}`, [secret]);

    assert.equal(result.includes(secret), false);
    assert.equal(result.includes(fingerprint(secret)), false);
    assert.equal(result, `token=${REDACTED} fingerprint=${REDACTED}`);
  });

  it('redacts longest supplied values before their prefixes and their fingerprints', () => {
    const prefix = 'prefix-';
    const full = prefix + 'value-' + 'a'.repeat(24);
    const result = redactSecrets(`${prefix} ${full} ${fingerprint(full)}`, [prefix, full]);

    assert.equal(result.includes(prefix), false);
    assert.equal(result.includes(full), false);
    assert.equal(result.includes(fingerprint(full)), false);
    assert.equal((result.match(/\[redacted\]/g) ?? []).length, 3);
  });

  it('redacts token-shaped values in a 2 KB body without requiring their values (AC41 2 KB body)', () => {
    const bodyTokens = [sk, 'sk-' + 'or-v1-' + 'b'.repeat(40), jwt];
    const body = `${'x'.repeat(1800)} ${bodyTokens.join(' ')} ${'y'.repeat(180)} `;
    assert.ok(Buffer.byteLength(body) >= 2048);

    const result = redactSecrets(body, []);
    for (const token of bodyTokens) assert.equal(result.includes(token), false);
    assert.equal((result.match(/\[redacted\]/g) ?? []).length, 3);
  });

  it('redacts unsigned JWTs with an empty signature segment', () => {
    const result = redactSecrets(`token=${unsignedJwt}`, []);

    assert.equal(result.includes(unsignedJwt), false);
    assert.equal(result, `token=${REDACTED}`);
  });

  it('redacts xAI keys and tokens ending in every supported punctuation character', () => {
    const xai = 'xai-' + 'A'.repeat(40);
    const values = [sk + '-', 'key_' + sk + '-', jwt + '-', ...['~', '-', '.', '+', '/', '='].map(bearer), xai];

    const result = redactSecrets(values.join(' '), []);
    for (const value of values) assert.equal(result.includes(value), false, value.slice(0, 8));
    assert.equal((result.match(/\[redacted\]/g) ?? []).length, values.length);
  });

  it('redacts stream events by pattern even with no supplied secret', () => {
    const event = { error: `${sk}-` };
    const result = JSON.stringify(redactEvent(event, []));

    assert.equal(result.includes(sk), false);
  });

  it('preserves live event keys and primitive value types while redacting string values', () => {
    const raw = 'raw-secret-value';
    const event = {
      usage: { tokens: 12, total_tokens: 3, cached: false, empty: null },
      toolCall: { arguments: { token: 'abc', password: 'p', apiKey: 'k', cookie: 'c' } },
      raw,
      content: sk,
    };

    const result = redactEvent(event, [raw]) as typeof event;
    assert.deepEqual(result.usage, { tokens: 12, total_tokens: 3, cached: false, empty: null });
    assert.deepEqual(result.toolCall.arguments, { token: 'abc', password: 'p', apiKey: 'k', cookie: 'c' });
    assert.equal(result.raw, REDACTED);
    assert.equal(result.content, REDACTED);
  });

  it('redacts persisted property names and preserves collisions without dropping values', () => {
    const secret = 'fixture-' + 'secret-key';
    const tokenKey = 'sk-' + 'key-' + 'k'.repeat(40);
    const result = redactJson({ [secret]: 1, [tokenKey]: 2 }, [secret]);
    const parsed = JSON.parse(result) as Record<string, number>;

    assert.equal(result.includes(secret), false);
    assert.equal(result.includes(tokenKey), false);
    assert.deepEqual(parsed, { [REDACTED]: 1, [`${REDACTED}#2`]: 2 });
  });

  it('preserves own __proto__ fields without changing the clone prototype', () => {
    const input = JSON.parse('{"__proto__":{"type":"error"},"type":"ok"}') as Record<string, unknown>;
    const parsed = JSON.parse(redactJson(input, [])) as Record<string, unknown>;

    assert.equal(Object.hasOwn(parsed, '__proto__'), true);
    assert.deepEqual(parsed.__proto__, { type: 'error' });
    assert.equal(parsed.type, 'ok');
    assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  });

  it('redacts sensitive key variants case-insensitively without invoking accessors or get traps', () => {
    const secret = 'opaque-' + 'value';
    const input = {
      token: secret,
      accessToken: secret,
      refresh_token: secret,
      'id-token': secret,
      apiKey: secret,
      api_key: secret,
      secret,
      clientSecret: secret,
      password: secret,
      authorization: secret,
      cookie: secret,
      'set-cookie': secret,
      'x-api-key': secret,
      get getter() {
        throw new Error('must not run');
      },
      get returnedSecret() {
        return secret;
      },
    };
    const guarded = new Proxy({ token: secret }, {
      get() {
        throw new Error('must not run');
      },
    });

    const parsed = JSON.parse(redactJson({ input, guarded }, [])) as Record<string, unknown>;
    assert.deepEqual(parsed.input, {
      token: REDACTED,
      accessToken: REDACTED,
      refresh_token: REDACTED,
      'id-token': REDACTED,
      apiKey: REDACTED,
      api_key: REDACTED,
      secret: REDACTED,
      clientSecret: REDACTED,
      password: REDACTED,
      authorization: REDACTED,
      cookie: REDACTED,
      'set-cookie': REDACTED,
      'x-api-key': REDACTED,
      getter: REDACTED,
      returnedSecret: REDACTED,
    });
    assert.deepEqual(parsed.guarded, { token: REDACTED });
    assert.equal(redactError({ token: secret }, []), '{"token":"[redacted]"}');
  });

  it('memoizes shared DAG clones while marking true cycles', () => {
    let node: Record<string, unknown> = { value: 'leaf' };
    for (let index = 0; index < 40; index += 1) node = { a: node, b: node };

    const started = Date.now();
    const clone = redactEvent(node, []) as Record<string, unknown>;
    assert.ok(Date.now() - started < 1_000, '40-level DAG must not expand per path');
    let cursor = clone;
    for (let index = 0; index < 40; index += 1) {
      assert.strictEqual(cursor.a, cursor.b, `level ${index} must reuse its shared clone`);
      cursor = cursor.a as Record<string, unknown>;
    }
  });

  it('drops functions including toJSON and copies shared values while marking true cycles', () => {
    const secret = 'fixture-' + 'secret-value';
    const shared = { value: `safe ${secret}` };
    const input: Record<string, unknown> = {
      a: shared,
      b: shared,
      callback() {
        return secret;
      },
      toJSON() {
        return secret;
      },
    };
    input.self = input;

    const result = redactJson(input, [secret]);
    const parsed = JSON.parse(result) as Record<string, unknown>;
    assert.equal(result.includes(secret), false);
    assert.deepEqual(parsed.a, { value: `safe ${REDACTED}` });
    assert.deepEqual(parsed.b, { value: `safe ${REDACTED}` });
    assert.equal(parsed.self, '[circular]');
    assert.equal('callback' in parsed, false);
    assert.equal('toJSON' in parsed, false);
  });

  it('handles unreadable and primitive Error message descriptors without throwing', () => {
    const unreadable = new Error('ignored');
    Object.defineProperty(unreadable, 'message', { get() { throw new Error('must not run'); } });
    const numeric = new Error('ignored');
    Object.defineProperty(numeric, 'message', { value: 42 });

    assert.equal(redactError(unreadable, []), '[unreadable]');
    assert.equal(redactError(numeric, []), '42');
  });

  it('redacts Error messages and emits a single escaped line', () => {
    const secret = 'sk-' + 'ant-' + 'z'.repeat(40);
    const error = redactError(new Error(`request\nfailed\r${secret}\u0007`), [secret]);

    assert.equal(error.includes(secret), false);
    assert.equal(error.includes('\n'), false);
    assert.equal(error.includes('\r'), false);
    assert.equal(error.includes('\u0007'), false);
    assert.match(error, /request\\nfailed\\r\[redacted\]\\u0007/);
  });
});

describe('redaction of serialized JSON string literals (TC-1)', () => {
  const BS = '\\';
  const longSk = 'sk-' + 'ant-' + 'q'.repeat(40);
  const xai = 'xai-' + 'Q'.repeat(40);

  it('a token after a JSON letter escape is redacted', () => {
    const escapes = ['n', 'r', 't', 'b', 'f', 'u0001'];
    for (const escape of escapes) {
      for (const token of [longSk, xai, jwt]) {
        // Built by hand: JSON.stringify never emits some of these escapes.
        const text = `{"message":"line${BS}${escape}${token} tail"}`;
        const result = redactSecrets(text, []);
        assert.equal(result.includes(token.slice(0, 12)), false, `${escape} ${token.slice(0, 4)}`);
        assert.equal(JSON.parse(result).message.includes(REDACTED), true);
      }
    }
  });

  it('a backslash-u-0041 escape before sk- is not a token boundary', () => {
    const text = `{"message":"${BS}u0041${longSk}"}`;
    assert.equal(redactSecrets(text, []), text);
    assert.equal(redactSecrets(`A${longSk}`, []), `A${longSk}`);
  });

  it('an escape inside a token is redacted whole', () => {
    // Raw text has sk- plus 8 characters before the escape, too short for the raw pattern.
    const token = 'sk-' + 'abcdefgh' + 'a' + 'z'.repeat(30);
    const escaped = 'sk-abcdefgh' + `${BS}u0061` + 'z'.repeat(30);
    const text = `{"message":"before ${escaped} after"}`;
    const result = redactSecrets(text, []);
    assert.equal(JSON.parse(result).message, `before ${REDACTED} after`);
    for (const fragment of ['sk-abcdefgh', 'z'.repeat(30), token]) assert.equal(result.includes(fragment), false, fragment);
  });

  it('Bearer with an escaped tab inside serialized JSON is redacted', () => {
    const credential = 'A'.repeat(32);
    const result = redactSecrets(`{"header":"Bearer${BS}t${credential}"}`, []);
    assert.equal(result.includes(credential), false);
    assert.equal(JSON.parse(result).header, REDACTED);
  });

  it('an escaped backslash before n does not create a token boundary', () => {
    const text = JSON.stringify({ m: `a${BS}n${longSk}` });
    assert.equal(redactSecrets(text, []), text);
  });

  it('redacted serialized JSON still parses and keeps its layout', () => {
    const value = { a: 1, nested: { message: 'x\n' + longSk, keep: 'plain' }, list: ['y\t' + jwt, 2] };
    for (const text of [JSON.stringify(value), JSON.stringify(value, null, 2)]) {
      const result = redactSecrets(text, []);
      const parsed = JSON.parse(result);
      assert.deepEqual(parsed, { a: 1, nested: { message: 'x\n' + REDACTED, keep: 'plain' }, list: ['y\t' + REDACTED, 2] });
      assert.equal(result.split('\n').length, text.split('\n').length);
      assert.equal(result.replace(/"[^"]*\[redacted\]"/g, '""'), text.replace(/"x\\n[^"]*"|"y\\t[^"]*"/g, '""'));
    }
  });

  // Linear-time guard: a quadratic scan of 1 MB takes minutes, so a loose bound
  // still catches a regression while tolerating a loaded test machine.
  it('1 MB of unterminated escaped quotes, and 1 MB of valid JSON, each redact in linear time', () => {
    const unterminated = '"' + `${BS}"`.repeat(512 * 1024);
    const valid = JSON.stringify(Array.from({ length: 40_000 }, (_, index) => ({ id: index, note: `n${BS}${index}` })));
    assert.ok(unterminated.length >= 1024 * 1024 && valid.length >= 1024 * 1024);
    for (const text of [unterminated, valid]) {
      const started = performance.now();
      const result = redactSecrets(text, []);
      const elapsed = performance.now() - started;
      assert.equal(result, text);
      assert.ok(elapsed < 2_000, `${elapsed.toFixed(1)} ms`);
    }
  });

  it('a registered whole credential JSON blob with an sk- field and an opaque grant is replaced whole', () => {
    const opaque = 'opaque-grant-' + 'g'.repeat(24);
    const blob = JSON.stringify({ claudeAiOauth: { accessToken: longSk, refreshToken: opaque } });
    const result = redactSecrets(`backend failed on ${blob} while writing`, [blob]);
    assert.equal(result, `backend failed on ${REDACTED} while writing`);
    assert.equal(result.includes(opaque), false);
  });

  it('a registered secret spanning a quote in plain text is replaced whole', () => {
    const secret = 'prefix-opaque"x' + BS + 'n' + longSk;
    const result = redactSecrets(`error "${secret}" end`, [secret]);
    assert.equal(result, `error "${REDACTED}" end`);
    assert.equal(result.includes('prefix-opaque'), false);
  });

  it('a registered marker-substring secret leaves markers intact in decoded literals', () => {
    // The exact pass turns the raw `a\nred` into `a\n[redacted]`; decoding that
    // literal must not match `red` inside the marker again.
    const text = `{"secret":"fixture-secret","note":"a${BS}nred"}`;
    const result = redactSecrets(text, ['red', 'fixture-secret']);
    assert.deepEqual(JSON.parse(result), { secret: REDACTED, note: `a\n${REDACTED}` });
  });

  it('a token inside doubly-serialized JSON is redacted', () => {
    const inner = JSON.stringify({ t: 'a\n' + longSk });
    const text = JSON.stringify({ x: inner });
    const result = redactSecrets(text, []);
    assert.equal(result.includes(longSk.slice(0, 12)), false);
    assert.deepEqual(JSON.parse(JSON.parse(result).x), { t: 'a\n' + REDACTED });
  });

  it('an escaped token character in doubly-serialized JSON is redacted whole', () => {
    const inner = `{"t":"sk-${'a'.repeat(20)}${BS}u0041${'z'.repeat(30)}"}`;
    const result = redactSecrets(JSON.stringify({ x: inner }), []);
    assert.equal(result.includes('sk-' + 'a'.repeat(20)), false);
    assert.equal(result.includes('z'.repeat(30)), false);
    assert.deepEqual(JSON.parse(JSON.parse(result).x), { t: REDACTED });
  });

  it('a slash-escaped Bearer credential in doubly-serialized JSON is redacted whole', () => {
    const credential = `${'A'.repeat(20)}/${'B'.repeat(20)}`;
    const inner = `{"authorization":"Bearer ${'A'.repeat(20)}${BS}/${'B'.repeat(20)}"}`;
    const result = redactSecrets(JSON.stringify({ x: inner }), []);
    assert.equal(result.includes(credential), false);
    assert.equal(result.includes('B'.repeat(20)), false);
    assert.deepEqual(JSON.parse(JSON.parse(result).x), { authorization: REDACTED });
  });

  it('redacts padded Bearer credentials after reserializing an escape-hidden token', () => {
    const bearerCredential = `Bearer ${'A'.repeat(24)}==`;
    const text = `{"message":"line${BS}n${longSk} ${bearerCredential}${BS}/v1"}`;
    const result = redactSecrets(text, []);
    assert.equal(result.includes(bearerCredential), false);
    assert.deepEqual(JSON.parse(result), { message: `line\n${REDACTED} ${REDACTED}/v1` });
  });

  it('redacts padded Bearer credentials after reserializing an escaped registered secret', () => {
    const bearerCredential = `Bearer ${'A'.repeat(24)}==`;
    const secret = 'password\nxyz';
    const text = JSON.stringify({ message: `line\n${secret} ${bearerCredential}/v1` });
    const result = redactSecrets(text, [secret]);
    assert.equal(result.includes(bearerCredential), false);
    assert.deepEqual(JSON.parse(result), { message: `line\n${REDACTED} ${REDACTED}/v1` });
  });

  it('redacts padded Bearer credentials before a slash in plain text', () => {
    const bearerCredential = `Bearer ${'A'.repeat(24)}==`;
    assert.equal(redactSecrets(`${bearerCredential}/v1`, []), `${REDACTED}/v1`);
  });

  it('redacts padded Bearer credentials after reserializing nested JSON', () => {
    const bearerCredential = `Bearer ${'A'.repeat(24)}==`;
    const inner = `{"message":"line${BS}n${longSk} ${bearerCredential}${BS}/v1"}`;
    const result = redactSecrets(JSON.stringify({ x: inner }), []);
    assert.equal(result.includes(bearerCredential), false);
    assert.deepEqual(JSON.parse(JSON.parse(result).x), { message: `line\n${REDACTED} ${REDACTED}/v1` });
  });

  it('a registered escaped literal secret is replaced before literal redaction', () => {
    const secret = `head-opaque "a${BS}n${longSk}" tail-opaque`;
    const result = redactSecrets(`error ${secret} end`, [secret]);
    assert.equal(result, `error ${REDACTED} end`);
  });

  it('a registered credential blob is replaced after outer JSON decoding', () => {
    const opaque = 'opaque-grant-' + 'g'.repeat(24);
    const blob = JSON.stringify({ claudeAiOauth: { accessToken: longSk, refreshToken: opaque } });
    const result = redactSecrets(JSON.stringify({ stderr: `claude: ${blob}` }), [blob]);
    assert.equal(result.includes(opaque), false);
    assert.deepEqual(JSON.parse(result), { stderr: `claude: ${REDACTED}` });
  });
});

// AC41 (HP-H3-12). Each subtest runs one real writer with the synthetic
// failure body and inspects what that writer actually persisted or printed.
// "redaction proof" rows fail if the named writer boundary stops redacting;
// "non-propagation control" rows assert the writer's fixed artifact and do
// not claim a redactor ran. Later slices add the remaining writers here.
describe('AC41 writer sweep', () => {
  it('uses the three synthetic fixtures in a body of at least 2 KB', () => {
    assert.equal(AC41_FIXTURES.length, 3);
    assert.ok(Buffer.byteLength(AC41_BODY) >= 2_048);
    for (const fixture of AC41_FIXTURES) assert.ok(AC41_BODY.includes(fixture));
  });

  it('sweep: no fixture secret survives in any writer', async (t) => {
    const covered: number[] = [];
    const sweepRow = async (title: string, fn: () => Promise<void>): Promise<void> => {
      covered.push(Number(/^row (\d+) /.exec(title)?.[1]));
      await t.test(title, fn);
    };

    await sweepRow('row 1 Claude switch step-7 failure: switch_log.error and steps_json (non-propagation control)', async () => {
      const artifacts = await runSwitchStep7();
      assert.equal(artifacts.thrown, 'true');
      assert.equal(artifacts.outcome, 'rolled-back');
      assert.equal(artifacts.error, 'keychain-write-failed');
      assert.equal(artifacts.detail, 'step-7');
      assert.equal((JSON.parse(artifacts.stepsJson ?? '{}') as { failedStep?: number }).failedStep, 7);
      for (const key of ['error', 'detail', 'stepsJson']) assert.deepEqual(leakedFixtures(artifacts[key]), [], key);
    });

    await sweepRow('row 2 Anthropic poll 4xx: usage_polls.last_status (non-propagation control)', async () => {
      const artifacts = await runPoll4xx();
      assert.equal(artifacts.bodyServed, 'true');
      assert.equal(artifacts.lastStatus, 'http-403');
      assert.deepEqual(leakedFixtures(artifacts.lastStatus), []);
    });

    // Two stacked boundaries guard this line (the tick's redactError and the
    // loop's redactedLog); the proof fails only when both are bypassed.
    await sweepRow('row 14 auto thrown tick: auto log line (redaction proof)', async () => {
      const { log } = await runAutoThrownTick();
      assert.match(log ?? '', /^auto: tick error: ac41-failure-pad /);
      assert.deepEqual(leakedFixtures(log), []);
    });

    // Two stacked boundaries: the report's pre-serialization redactJson and
    // runExecutingCommand's output redaction. The five-family control-character
    // regression in report-cutover.test.ts separately pins the redactJson boundary.
    await sweepRow('row 16 report cutover: text and --json output (redaction proof)', async () => {
      const artifacts = await runReportCutover();
      assert.ok(JSON.parse((artifacts.json ?? '').split('\n')[0] ?? 'null'));
      assert.match(artifacts.json ?? '', /ac41-failure-pad/);
      assert.match(artifacts.text ?? '', /ac41-failure-pad/);
      for (const key of ['json', 'text']) assert.deepEqual(leakedFixtures(artifacts[key]), [], key);
    });

    // Stored rows prove the write boundary; command output proves write and read boundaries together.
    await sweepRow('row 17 status switches, relogins and AC33 JSON (redaction proof)', async () => {
      const artifacts = await runStatusHistory();
      assert.match(artifacts.storedSwitchError ?? '', /ac41-failure-pad/);
      assert.match(artifacts.storedUsageStatus ?? '', /ac41-failure-pad/);
      assert.match(artifacts.storedReloginDetail ?? '', /^sha256:[0-9a-f]{16}$/);
      assert.equal((JSON.parse(artifacts.switchesJson ?? '{}') as { switches: unknown[] }).switches.length, 1);
      assert.equal((JSON.parse(artifacts.reloginsJson ?? '{}') as { relogins: unknown[] }).relogins.length, 1);
      assert.match(artifacts.statusJson ?? '', /ac41-failure-pad/);
      for (const [key, value] of Object.entries(artifacts)) assert.deepEqual(leakedFixtures(value), [], key);
    });

    // Doctor rows (HP-H3-12B). Each runs the real `qlb doctor` CLI for text and
    // --json and reads the newest health_log.failing_json. Text and JSON pass the
    // doctor report boundary (redactCheck); S64-blocking rows are written to
    // history behind a second boundary (appendHealthLog's redactJson), so a
    // history proof fails only when both are bypassed.
    const assertDoctorClean = (artifacts: DoctorArtifacts, name: string): void => {
      assert.match(artifacts.text, new RegExp(`\\] ${name}: `));
      for (const key of ['message', 'text', 'json', 'history'] as const) assert.deepEqual(leakedFixtures(artifacts[key]), [], key);
    };

    await sweepRow('row 4 doctor claude:switch-journal: unfinished journals redact text/JSON and failing_json', async () => {
      const artifacts = await runDoctorSwitchJournal();
      assert.equal(artifacts.level, 'FAIL');
      assert.match(artifacts.message ?? '', /^unfinished Claude switch journal .*attemptId=.*ac41-failure-pad.* step=7 from=ac41-from-slot to=ac41-to-slot; run qlb claude journal resolve --forward or qlb claude journal resolve --back$/);
      assert.equal(artifacts.historyHasRow, true);
      assertDoctorClean(artifacts, 'claude:switch-journal');
    });

    await sweepRow('row 5 doctor journal:in-progress: text/JSON (redaction proof); INFO row absent from failing_json (control)', async () => {
      const artifacts = await runDoctorJournalInProgress();
      assert.equal(artifacts.level, 'INFO');
      assert.match(artifacts.message ?? '', /^C-swap import lock is fresh; phases=\[redacted\]:invalid, \[redacted\]:invalid, \[redacted\]:invalid$/);
      assert.equal(artifacts.historyHasRow, false);
      assertDoctorClean(artifacts, 'journal:in-progress');
    });

    await sweepRow('row 6 doctor undo:incomplete: fixed text/JSON and failing_json (non-propagation control)', async () => {
      const artifacts = await runDoctorUndoIncomplete();
      assert.equal(artifacts.level, 'FAIL');
      assert.equal(artifacts.message, 'undo-unfinished: undo_began_at=1234; run qlb undo cswap --resume');
      assert.equal(artifacts.historyHasRow, true);
      assertDoctorClean(artifacts, 'undo:incomplete');
    });

    await sweepRow('row 7 doctor undo:lineage-match: fixed text/JSON and failing_json (non-propagation control)', async () => {
      const artifacts = await runDoctorUndoLineage();
      assert.equal(artifacts.level, 'FAIL');
      assert.equal(artifacts.message, 'refused: active-slot-missing');
      assert.equal(artifacts.historyHasRow, true);
      assertDoctorClean(artifacts, 'undo:lineage-match');
    });

    await sweepRow('row 8 doctor claude:active: fixed text/JSON and failing_json (non-propagation control)', async () => {
      const artifacts = await runDoctorClaudeActive();
      assert.equal(artifacts.level, 'FAIL');
      assert.equal(artifacts.message, 'active Claude login names a dead or archived slot');
      assert.equal(artifacts.historyHasRow, true);
      assertDoctorClean(artifacts, 'claude:active');
    });

    await sweepRow('row 11 doctor claude:unpersisted-token: text/JSON and failing_json (redaction proof)', async () => {
      const artifacts = await runDoctorUnpersistedToken();
      assert.equal(artifacts.level, 'FAIL');
      assert.match(artifacts.message ?? '', /^unpersisted Claude token evidence without later recovery: ac41-failure-pad .*; re-login affected slot\(s\): log in to Claude Code as each account and run qlb claude add --replace <id>; if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command$/);
      assert.equal(artifacts.historyHasRow, true);
      assertDoctorClean(artifacts, 'claude:unpersisted-token');
    });

    // Doctor advisory rows (HP-H3-12C). Rows 3, 9, 10 and 12 are non-propagation
    // controls: the AC41 body sits at the row's real input but the check normalizes
    // or never reads it, so they assert the fixed artifact and zero forwarding and
    // do not claim a redactor ran. Row 13 differs: the body does reach its message,
    // behind two stacked redaction boundaries. All five rows are advisory (WARN
    // outside the S64 blocking list, or claude:login-expiry, which S64 always
    // excludes), so their history assertion is exact absence from failing_json.
    await sweepRow('row 3 doctor auto:parked: fixed text/JSON; absent from failing_json (non-propagation control)', async () => {
      const artifacts = await runDoctorAutoParked();
      assert.equal(artifacts.level, 'WARN');
      assert.equal(artifacts.message, 'parked marker unreadable');
      assert.equal(artifacts.historyHasRow, false);
      assertDoctorClean(artifacts, 'auto:parked');
    });

    await sweepRow('row 9 doctor claude:login-expiry: fixed text/JSON; absent from failing_json (non-propagation control)', async () => {
      const artifacts = await runDoctorLoginExpiry();
      assert.equal(artifacts.level, 'WARN');
      assert.equal(artifacts.message, 'Claude credential unreadable for slot ac41-slot');
      assert.equal(artifacts.historyHasRow, false);
      assertDoctorClean(artifacts, 'claude:login-expiry');
    });

    await sweepRow('row 10 doctor claude:unclaimed: fixed text/JSON; absent from failing_json (non-propagation control)', async () => {
      const artifacts = await runDoctorUnclaimed();
      assert.equal(artifacts.level, 'WARN');
      assert.equal(artifacts.message, `1 unclaimed Claude stash(es) older than 30 days: qlb claude restore-unclaimed ${AC41_STASH_ID} ac41-slot`);
      assert.equal(artifacts.historyHasRow, false);
      assertDoctorClean(artifacts, 'claude:unclaimed');
    });

    await sweepRow('row 12 doctor fs:stray-temps: path-only text/JSON; absent from failing_json (non-propagation control)', async () => {
      const artifacts = await runDoctorStrayTemps();
      assert.equal(artifacts.level, 'WARN');
      assert.match(artifacts.message ?? '', /^1 stray temporary file found: \/.*\/\.qlb-ac41\.999999999\.aaaaaaaaaaaaaaaa\.tmp$/);
      assert.equal(artifacts.historyHasRow, false);
      assertDoctorClean(artifacts, 'fs:stray-temps');
    });

    await sweepRow('row 13 doctor claude:version-drift: text/JSON (stacked redaction proof); absent from failing_json', async () => {
      // The probe output reaches the message, guarded by two stacked boundaries:
      // readClaudeVersion's redaction, then the doctor report boundary. The proof
      // fails only when both are bypassed.
      const artifacts = await runDoctorVersionDrift();
      assert.equal(artifacts.level, 'WARN');
      assert.match(artifacts.message ?? '', /^Claude Code version drift: recorded Claude Code 1\.0\.0; installed ac41-failure-pad /);
      assert.equal(artifacts.historyHasRow, false);
      assertDoctorClean(artifacts, 'claude:version-drift');
    });

    // Remaining writers (HP-H3-12D). Commands run through their real entrypoints
    // against isolated test-mode stores.
    const assertClean = (artifacts: Record<string, string | null>): void => {
      for (const [key, value] of Object.entries(artifacts)) assert.deepEqual(leakedFixtures(value), [], key);
    };

    await sweepRow('row 15 Claude switch journal error, steps and detail (non-propagation control; configText excluded)', async () => {
      // The v1 journal has no error or steps field and the switch never copies a
      // thrown body into it. configText is verbatim rollback material and is
      // deliberately left out of this assertion.
      const artifacts = await runSwitchJournalFields();
      assert.notEqual(artifacts.journal, null);
      assert.equal(artifacts.detail, null);
      const keys = (artifacts.keys ?? '').split(',');
      assert.equal(keys.includes('error'), false);
      assert.equal(keys.includes('steps'), false);
      assert.equal(keys.includes('configText'), false);
      assertClean(artifacts);
    });

    await sweepRow('row 18 auto resume and drill-begin output (non-propagation control)', async () => {
      const artifacts = await runAutoResumeDrillBegin();
      assert.equal(artifacts.resumeTextCode, '0');
      assert.equal(artifacts.resumeTextStdout, 'cleared-invalid');
      assert.deepEqual(JSON.parse(artifacts.resumeJsonStdout ?? ''), { provider: 'anthropic', resumed: 'cleared-invalid', suspendedUntil: null });
      assert.equal(artifacts.drillTextCode, '0');
      assert.equal(artifacts.drillTextStdout, 'auto drill began');
      assert.equal(artifacts.storedMarker, '');
      assert.equal(artifacts.storedDrillBeganAt, '30');
      assertClean(artifacts);
    });

    await sweepRow('row 19 lifecycle drill-done refusal (non-propagation control)', async () => {
      const artifacts = await runLifecycleDrillDone();
      assert.equal(artifacts.textCode, '3');
      assert.equal(artifacts.textStderr, 'lifecycle drill refused: drill-rows-missing: usage-5xx,fail-step-8,breaker-rows,undo-dry-run');
      const json = JSON.parse(artifacts.jsonStdout ?? '') as { ok: boolean; code: string; missing: string[] };
      assert.deepEqual({ ok: json.ok, code: json.code, missing: json.missing }, { ok: false, code: 'drill-rows-missing', missing: ['usage-5xx', 'fail-step-8', 'breaker-rows', 'undo-dry-run'] });
      assertClean(artifacts);
    });

    await sweepRow('row 24 auto drill-abort and drill-begin failure output (redaction proof)', async () => {
      const artifacts = await runAutoDrillAbortBeginFailure();
      assert.equal(artifacts.abortTextCode, '1');
      assert.match(artifacts.abortTextStderr ?? '', /agent-not-ready/);
      assert.equal(artifacts.abortJsonCode, '1');
      const abort = JSON.parse(artifacts.abortJsonStdout ?? '') as { code: string; aborted: boolean; agent: { state: string } };
      assert.deepEqual([abort.code, abort.aborted, abort.agent.state], ['agent-not-ready', false, 'probe-failed']);
      assert.equal(JSON.parse(artifacts.storedAttempts ?? '[]').length, 1);
      assert.equal(artifacts.beginJsonCode, '1');
      const begin = JSON.parse(artifacts.beginJsonStdout ?? '') as { code: string; error: string; agent: { state: string } };
      assert.deepEqual([begin.code, begin.agent.state], ['agent-not-ready', 'unloaded']);
      assert.match(begin.error, /ac41-failure-pad/);
      assert.equal(artifacts.storedDrillBeganAt, 'null');
      assertClean(artifacts);
    });

    await sweepRow('row 20 undo C-swap --dry-run --record-drill output (redaction proof)', async () => {
      const artifacts = await runUndoRecordDrill();
      assert.equal(artifacts.textCode, '0');
      assert.match(artifacts.textStdout ?? '', /^activeAccountNumber=1\nslot 1: update claude-swap\/account-1-ac41-failure-pad /);
      const json = JSON.parse(artifacts.jsonStdout ?? '') as { activeAccountNumber: number; dryRun: boolean; slots: Array<{ item: string }> };
      assert.equal(json.activeAccountNumber, 1);
      assert.equal(json.dryRun, true);
      assert.equal(json.slots.length, 1);
      assert.match(json.slots[0]?.item ?? '', /^account-1-ac41-failure-pad /);
      assert.match(artifacts.storedDryRunAt ?? '', /^1:0:[0-9a-f-]{36}:123$/);
      assertClean(artifacts);
    });

    await sweepRow('row 21 Claude journal rollback output and switch_log row (non-propagation control)', async () => {
      const artifacts = await runJournalResolve();
      assert.equal(artifacts.backCode, '0');
      assert.match(artifacts.backStdout ?? '', /^Claude journal resolved back \([0-9a-f]{12}\)$/);
      assert.deepEqual(JSON.parse(artifacts.switchRows ?? ''), [{ from_account: 'ac41-from-slot', to_account: 'ac41-to-slot', detail: 'journal-back', error: null, steps_json: JSON.stringify({ attempt: 'ac41-attempt' }) }]);
      assertClean(artifacts);
    });

    await sweepRow('row 22 C-swap import --reconcile text and --json (non-propagation control)', async () => {
      const artifacts = await runImportReconcile();
      for (const mode of ['text', 'json']) {
        assert.equal(artifacts[`${mode}Code`], '3');
        assert.equal(artifacts[`${mode}Stderr`], 'import cswap refused: import-journal-unclassifiable ac41-run');
      }
      assertClean(artifacts);
    });

    await sweepRow('row 23 lifecycle sentinels record output and stored sentinel (redaction proof)', async () => {
      const artifacts = await runSentinelsRecord();
      assert.equal(artifacts.textCode, '0');
      assert.match(artifacts.textStderr ?? '', /^lifecycle sentinel recorded: ac41-failure-pad /);
      assert.match(artifacts.storedVersion ?? '', /^ac41-failure-pad /);
      assert.equal((JSON.parse(artifacts.jsonStdout ?? '') as { claudeCodeVersion: string }).claudeCodeVersion, artifacts.storedVersion);
      assertClean(artifacts);
    });

    await sweepRow('row 25 cutover remeasure note and commit failure (redaction proof)', async () => {
      const artifacts = await runCutoverRemeasure();
      assert.equal(artifacts.failedJsonCode, '1');
      assert.match(artifacts.failedJsonStderr ?? '', /^qlb cutover: ac41-failure-pad /);
      assert.equal(artifacts.textCode, '0');
      assert.match(artifacts.textStdout ?? '', /^cutover remeasured: generation 1 /);
      const stored = JSON.parse(artifacts.storedHistory ?? '[]') as Array<{ note: string; generation: number }>;
      assert.deepEqual(stored.map((entry) => entry.generation), [0]);
      assert.match(stored[0]!.note, /^ac41-failure-pad .*\[redacted\]/);
      assertClean(artifacts);
    });

    assert.deepEqual([...covered].sort((left, right) => left - right), Array.from({ length: AC41_INVENTORY_ROWS }, (_, index) => index + 1));
  });
});

describe('proxy-safe error classification (TC-14, A12b)', () => {
  it('a proxy with a cyclic prototype is walked a bounded number of times', () => {
    let steps = 0;
    // The escape hatch keeps the unbounded walk on main from hanging the suite.
    const cyclic: object = new Proxy({}, {
      getPrototypeOf() {
        steps += 1;
        if (steps > 1000) throw new Error('unbounded prototype walk');
        return cyclic;
      },
    });
    assert.equal(redactError(cyclic, []), '[unreadable]');
    assert.ok(steps <= 32, `prototype walk took ${steps} steps`);

    steps = 0;
    const handler: ProxyHandler<object> = {
      getPrototypeOf() {
        steps += 1;
        if (steps > 1000) throw new Error('unbounded prototype walk');
        return new Proxy({}, handler);
      },
    };
    assert.equal(redactError(new Proxy({}, handler), []), '[unreadable]');
    assert.ok(steps <= 32, `endless prototype chain took ${steps} steps`);
  });

  it('a replaced DOMException message getter is never run', () => {
    const original = Object.getOwnPropertyDescriptor(DOMException.prototype, 'message')!;
    let ran = false;
    Object.defineProperty(DOMException.prototype, 'message', {
      configurable: true,
      get() { ran = true; return 'replaced'; },
    });
    try {
      assert.equal(redactError(new DOMException('request timed out', 'TimeoutError'), []), 'request timed out');
      assert.equal(ran, false);
    } finally {
      Object.defineProperty(DOMException.prototype, 'message', original);
    }
  });

  it('a DOMException with an empty message falls back to its name', () => {
    assert.equal(redactError(new DOMException('', 'TimeoutError'), []), 'TimeoutError');
  });

  it('a DOMException with a token-shaped message is redacted', () => {
    const token = 'sk-' + 'ant-' + 'q'.repeat(40);
    const result = redactError(new DOMException(`aborted with ${token}`, 'AbortError'), []);
    assert.equal(result.includes(token), false);
    assert.equal(result, 'aborted with [redacted]');
  });

  it('{a: p, b: p} with a rejecting proxy array redacts both to [redacted]', () => {
    // The length reported here passes the safe-integer check but makes
    // `out.length = length` throw after the memo entry was created.
    const rejecting = new Proxy<unknown[]>([], {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'length') return { value: 2 ** 40, writable: true, enumerable: false, configurable: false };
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    assert.deepEqual(JSON.parse(redactJson({ a: rejecting, b: rejecting }, [])), { a: '[redacted]', b: '[redacted]' });
  });
});

describe('bounded classification exports (TC-14)', () => {
  class Base extends Error {}
  class Derived extends Base {}

  /** A value whose chain holds `total` objects, the last being Error.prototype. */
  function errorAtDepth(total: number, message: string): object {
    let proto: object = Error.prototype;
    for (let index = 0; index < total - 2; index += 1) proto = Object.create(proto);
    return Object.create(proto, { message: { value: message } });
  }

  it('isInstanceOf matches instanceof for ordinary values', () => {
    assert.equal(isInstanceOf(new Derived(), Derived), true);
    assert.equal(isInstanceOf(new Derived(), Base), true);
    assert.equal(isInstanceOf(new Derived(), Error), true);
    assert.equal(isInstanceOf(new Base(), Derived), false);
    assert.equal(isInstanceOf(new Date(), Date), true);
    assert.equal(isInstanceOf(new Date(), Object), true);
    assert.equal(isInstanceOf(new Date(), Error), false);
    assert.equal(isInstanceOf(Derived.prototype, Derived), false);
    assert.equal(isInstanceOf(Object.create(null), Object), false);
    for (const primitive of [undefined, null, 0, 'text', true, 1n, Symbol('s')]) {
      assert.equal(isInstanceOf(primitive, Object), false);
    }
  });

  it('isInstanceOf never runs Symbol.hasInstance', () => {
    let ran = false;
    class Hooked {
      static [Symbol.hasInstance](): boolean { ran = true; return true; }
    }
    assert.equal(isInstanceOf({}, Hooked), false);
    assert.equal(ran, false);
  });

  it('dataProperty reads own and inherited data properties', () => {
    const error = Object.assign(new Error('x'), { exitCode: 3 });
    assert.equal(dataProperty(error, 'exitCode'), 3);
    assert.equal(dataProperty(error, 'message'), 'x');
    assert.equal(dataProperty(Object.create({ code: 'inherited' }), 'code'), 'inherited');
    assert.equal(dataProperty(new Error('x'), 'missing'), undefined);
    assert.equal(dataProperty('text', 'length'), undefined);
    assert.equal(dataProperty(null, 'code'), undefined);
  });

  it('dataProperty never runs an accessor', () => {
    let ran = 0;
    const value = Object.defineProperty({}, 'exitCode', { get() { ran += 1; return 3; } });
    assert.equal(dataProperty(value, 'exitCode'), undefined);
    const inherited = Object.create(value);
    assert.equal(dataProperty(inherited, 'exitCode'), undefined);
    assert.equal(ran, 0);
  });

  it('a cyclic or endless prototype proxy is opaque within the bound', () => {
    let steps = 0;
    const cyclic: object = new Proxy({}, {
      getPrototypeOf() {
        steps += 1;
        if (steps > 1000) throw new Error('unbounded prototype walk');
        return cyclic;
      },
    });
    assert.equal(isInstanceOf(cyclic, Error), false);
    assert.equal(dataProperty(cyclic, 'exitCode'), undefined);
    assert.ok(steps <= 2 * 32, `cyclic walk took ${steps} steps`);

    steps = 0;
    const handler: ProxyHandler<object> = {
      getPrototypeOf() {
        steps += 1;
        if (steps > 1000) throw new Error('unbounded prototype walk');
        return new Proxy({}, handler);
      },
    };
    const endless = new Proxy({}, handler);
    assert.equal(isInstanceOf(endless, Error), false);
    assert.equal(dataProperty(endless, 'exitCode'), undefined);
    assert.ok(steps <= 2 * 32, `endless walk took ${steps} steps`);
  });

  it('throwing traps never escape', () => {
    let gets = 0;
    const hostile = new Proxy({}, {
      getPrototypeOf() { throw new Error('getPrototypeOf trap'); },
      getOwnPropertyDescriptor() { throw new Error('getOwnPropertyDescriptor trap'); },
      get() { gets += 1; throw new Error('get trap'); },
    });
    assert.equal(isInstanceOf(hostile, Object), false);
    assert.equal(dataProperty(hostile, 'exitCode'), undefined);
    assert.equal(gets, 0);
  });

  it('redactError keeps its Error.prototype boundary at depth 32', () => {
    assert.equal(redactError(errorAtDepth(32, 'deep'), []), 'deep');
    assert.equal(redactError(errorAtDepth(33, 'too deep'), []), '[unreadable]');
    assert.equal(isInstanceOf(errorAtDepth(32, 'deep'), Error), true);
    assert.equal(isInstanceOf(errorAtDepth(33, 'too deep'), Error), false);
  });
});
