import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const SRC = join(__dirname, '..', '..', 'src');

type Import = { specifier: string; typeOnly: boolean; symbols: string[] | '*' };

/** Parses every import of a module whose imports are kept to the plain `import … from '…';` form. */
function importsOf(file: string): Import[] {
  const text = readFileSync(join(SRC, file), 'utf8');
  assert.doesNotMatch(text, /\brequire\s*\(|\bimport\s*\(/, `${file} must not load modules dynamically`);
  const imports = [...text.matchAll(/^import\s+(type\s+)?([\s\S]*?)\s+from\s+'([^']+)';$/gm)].map((match) => {
    const clause = match[2].trim();
    const named = /\{([\s\S]*)\}/.exec(clause)?.[1] ?? '';
    const symbols = clause.startsWith('* as ') ? '*' as const : [
      ...(/^[A-Za-z_$][\w$]*\s*(,|$)/.test(clause) ? ['default'] : []),
      ...named.split(',').map((part) => part.trim()).filter((part) => part !== '' && !part.startsWith('type '))
        .map((part) => part.split(/\s+as\s+/)[0]),
    ];
    return { specifier: match[3], typeOnly: Boolean(match[1]), symbols };
  });
  assert.equal(imports.length, text.match(/^import\b/gm)?.length ?? 0, `${file} has an import this test cannot read`);
  return imports;
}

const OBSERVATION_FOR_PI_STATUS = [
  'configuredMatchLive', 'isPiCodexReadingStale', 'parsePiCodexObservation', 'slotIdPrefix',
  'PI_CODEX_EXPECTED_ACCOUNT_KEY', 'PI_CODEX_OBSERVATION_KEY',
];

/** Runtime imports each module may make; type-only imports are erased and always allowed. */
const ALLOWED: Record<string, Record<string, readonly string[] | 'any'>> = {
  'pi-codex-auth.ts': { 'node:fs': 'any', 'node:path': 'any' },
  'pi-codex-observation.ts': { './usage-freshness': ['PROVIDER_READING_MAX_AGE_MS'] },
  'pi-codex-db.ts': {
    'node:fs': ['existsSync'], 'node:sqlite': ['DatabaseSync'],
    './pi-codex-observation': ['PI_CODEX_EXPECTED_ACCOUNT_KEY', 'PI_CODEX_OBSERVATION_KEY'],
    './schema-version': ['readUserVersion', 'SCHEMA_VERSION'],
  },
  'pi-codex-observe.ts': {
    './codex-auth': ['codexSlotIdFromAccessToken'],
    './pi-codex-auth': ['piCodexEntryIsQlbPlaceholder', 'readPiCredentialStable'],
    './pi-codex-db': ['isManagedCodexSlot', 'openPiCodexDbReadOnly', 'readPiCodexKey'],
    './pi-codex-observation': OBSERVATION_FOR_PI_STATUS,
  },
  'commands/codex-pi-status.ts': {
    '../pi-codex-observe': ['piCodexStatusReport'],
    '../pi-codex-observation': OBSERVATION_FOR_PI_STATUS,
  },
};

/** Plan §3.5 P1: modules that refresh, write, switch or read the Codex CLI login. */
const BANNED = /(^|\/)(store|usage\/openai-codex|codex-active|codex-consume|codex-switch[\w-]*|oauth\/.*|token\/.*|single-consume|keychain[\w-]*|pi-migrate|migration|pi-gate|gate\/.*|auto[\w-]*(\/.*)?|adapters\/codex)$/;

describe('Pi Codex import allow-list (plan §3.5 P1, P7)', () => {
  it('covers every pi-codex module and the pi-status command', () => {
    const covered = [
      ...readdirSync(SRC).filter((name) => /^pi-codex-.*\.ts$/.test(name)),
      ...['codex-pi-status.ts', 'codex-pi-account.ts'].filter((name) => existsSync(join(SRC, 'commands', name)))
        .map((name) => `commands/${name}`),
    ].sort();
    assert.deepEqual(covered, Object.keys(ALLOWED).sort());
  });

  it('each module makes only its allowed runtime imports', () => {
    for (const [file, allowed] of Object.entries(ALLOWED)) {
      for (const { specifier, typeOnly, symbols } of importsOf(file)) {
        if (typeOnly) continue;
        const permitted = allowed[specifier];
        assert.ok(permitted, `${file} imports ${specifier}`);
        if (permitted === 'any') continue;
        assert.notEqual(symbols, '*', `${file} imports all of ${specifier}`);
        for (const symbol of symbols as string[]) assert.ok(permitted.includes(symbol), `${file} imports ${symbol} from ${specifier}`);
      }
    }
  });

  it('no allow-list entry names a credential, store or Codex CLI module', () => {
    for (const allowed of Object.values(ALLOWED)) {
      for (const specifier of Object.keys(allowed)) assert.doesNotMatch(specifier, BANNED, specifier);
    }
    for (const banned of ['../store', './usage/openai-codex', './codex-switch-binding', './oauth/refresh', './auto/openai-codex']) {
      assert.match(banned, BANNED);
    }
  });

  it('pi-status never uses the observed match, and the export never uses the live one', () => {
    for (const file of ['commands/codex-pi-status.ts', 'pi-codex-observe.ts']) {
      for (const { symbols } of importsOf(file)) assert.ok(symbols !== '*' && !symbols.includes('configuredMatchObserved'), file);
    }
    for (const { specifier, symbols } of importsOf('export.ts')) {
      if (!/pi-codex/.test(specifier)) continue;
      assert.equal(specifier, './pi-codex-observation', 'the export reads Pi Codex state only through pi-codex-observation');
      assert.ok(symbols !== '*' && !symbols.includes('configuredMatchLive'), 'the export imports configuredMatchLive');
    }
  });
});
