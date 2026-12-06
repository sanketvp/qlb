import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { PI_PROVIDERS } from '../src/lifecycle';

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

/**
 * Plan §3.5 P1: the only runtime imports each module may make, so none reaches the Store, a refresh,
 * the Keychain, a switch or the Codex CLI login. Type-only imports are erased and always allowed.
 */
const ALLOWED: Record<string, Record<string, readonly string[] | 'any'>> = {
  'pi-codex-auth.ts': { 'node:fs': 'any', 'node:path': 'any' },
  'pi-codex-observation.ts': { './usage-freshness': ['PROVIDER_READING_MAX_AGE_MS'] },
  'pi-codex-db.ts': {
    'node:fs': ['existsSync'], 'node:sqlite': ['DatabaseSync'],
    './pi-codex-observation': ['PI_CODEX_EXPECTED_ACCOUNT_KEY', 'PI_CODEX_OBSERVATION_KEY'],
    './schema-version': ['newerSchemaMessage', 'readUserVersion', 'SCHEMA_VERSION'],
  },
  'pi-codex-observe.ts': {
    './codex-auth': ['accessTokenExpiryMs', 'codexIdentityFromAccessToken', 'codexIdentityKey'],
    './pi-codex-auth': ['piCodexEntryIsQlbPlaceholder', 'readPiCredentialStable'],
    './pi-codex-db': ['isManagedCodexSlot', 'openPiCodexDbReadOnly', 'readCodexBackoffUntilS', 'readPiCodexKey', 'writePiCodexKey'],
    './pi-codex-observation': [...OBSERVATION_FOR_PI_STATUS, 'admitPiCodexProbe', 'piCodexPreSend', 'piCodexResult'],
    './usage/openai-codex-access': ['probeCodexUsageWithAccess'],
  },
  'commands/codex-pi-status.ts': {
    '../pi-codex-observe': ['observePiCodex', 'piCodexStatusReport'],
    '../pi-codex-observation': OBSERVATION_FOR_PI_STATUS,
  },
  'commands/codex-pi-account.ts': {
    '../pi-codex-db': ['isManagedCodexSlot', 'openPiCodexDbReadOnly', 'readPiCodexKey', 'writePiCodexKey'],
    '../pi-codex-observe': ['derivePiCodexIdentity'],
    '../pi-codex-observation': ['PI_CODEX_EXPECTED_ACCOUNT_KEY', 'slotIdPrefix'],
  },
  'usage/openai-codex-access.ts': {
    '../credentialed-fetch': ['fetchWithinOrigin'],
    '../codex-oauth': ['buildUsageRequest', 'parseUsage', 'usageWindowMatches'],
    './codex-usage-evidence': ['describeResponseShape'],
  },
};

const PI_CODEX_MODULES = [
  ...readdirSync(SRC).filter((name) => /^pi-codex-.*\.ts$/.test(name)),
  'usage/openai-codex-access.ts',
  ...['codex-pi-status.ts', 'codex-pi-account.ts'].filter((name) => existsSync(join(SRC, 'commands', name)))
    .map((name) => `commands/${name}`),
].sort();

describe('Pi Codex import allow-list (plan §3.5 P1, P7)', () => {
  it('covers every pi-codex module and the pi-status and pi-account commands', () => {
    assert.deepEqual(PI_CODEX_MODULES, Object.keys(ALLOWED).sort());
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

  it('pi-status never uses the observed match, and the export never uses the live one', () => {
    for (const file of ['commands/codex-pi-status.ts', 'commands/codex-pi-account.ts', 'pi-codex-observe.ts']) {
      for (const { symbols } of importsOf(file)) assert.ok(symbols !== '*' && !symbols.includes('configuredMatchObserved'), file);
    }
    const piCodexImports = importsOf('export.ts').filter(({ specifier }) => /pi-codex/.test(specifier));
    for (const { specifier, symbols } of piCodexImports) {
      assert.equal(specifier, './pi-codex-observation', 'the export reads Pi Codex state only through pi-codex-observation');
      assert.ok(symbols !== '*' && !symbols.includes('configuredMatchLive'), 'the export imports configuredMatchLive');
    }
  });

  it('the export builds its Pi Codex block from the observed match and the stored rows only (plan S3, P7)', () => {
    const runtime = importsOf('export.ts').filter(({ specifier, typeOnly }) => /pi-codex/.test(specifier) && !typeOnly);
    assert.deepEqual(runtime.map(({ specifier, symbols }) => ({ specifier, symbols: symbols === '*' ? symbols : [...symbols].sort() })), [{
      specifier: './pi-codex-observation',
      symbols: ['PI_CODEX_EXPECTED_ACCOUNT_KEY', 'PI_CODEX_OBSERVATION_KEY', 'configuredMatchObserved', 'isPiCodexReadingStale', 'parsePiCodexObservation', 'slotIdPrefix'],
    }]);
  });
});

function runtimeEdges(file: string): string[] {
  const text = readFileSync(join(SRC, file), 'utf8');
  assert.doesNotMatch(text, /\brequire\s*\(|\bimport\s*\(/, `${file} must not load modules dynamically`);
  const edges = [...text.matchAll(/^(?<keyword>import|export)\s+(?<typeOnly>type\s+)?[^;]*?\s+from\s+'(?<specifier>[^']+)';$/gm)]
    .map((edge) => edge.groups as { keyword: string; typeOnly?: string; specifier: string });
  assert.equal(edges.filter((edge) => edge.keyword === 'import').length, text.match(/^import\b/gm)?.length ?? 0, `${file} has an import this walk cannot read`);
  assert.equal(edges.length, text.match(/\bfrom\s+['"]/g)?.length ?? 0, `${file} has a module edge this walk cannot read`);
  return edges.filter((edge) => edge.typeOnly === undefined && edge.specifier.startsWith('.')).map(({ specifier }) => {
    const target = join(dirname(join(SRC, file)), specifier);
    const resolved = [`${target}.ts`, join(target, 'index.ts')].find((path) => existsSync(path));
    assert.ok(resolved, `${file} imports ${specifier}, which this walk cannot resolve`);
    return relative(SRC, resolved);
  });
}

function closure(roots: string[]): string[] {
  const seen = new Set<string>(roots);
  for (const file of seen) for (const next of runtimeEdges(file)) seen.add(next);
  return [...seen].sort();
}

const FORBIDDEN = /^(store|keychain|credential-backends|usage\/openai-codex|codex-active|codex-consume|codex-switch.*|auto.*|adapters\/.*|oauth\/.*|token\/.*|gate\/.*|pi-gate|pi-migrate|migration)\.ts$/;

describe('Pi Codex transitive imports (r5.1 I10)', () => {
  it('no S2/S3 module reaches the Store, a credential store, the Codex CLI usage poll, a refresh or a switch', () => {
    const reached = closure(PI_CODEX_MODULES);
    assert.deepEqual(reached.filter((file) => FORBIDDEN.test(file)), []);
    assert.deepEqual(reached.filter((file) => !PI_CODEX_MODULES.includes(file)), [
      'codex-auth.ts', 'codex-oauth.ts', 'credentialed-fetch.ts', 'fsutil.ts', 'schema-version.ts',
      'usage-freshness.ts', 'usage/codex-usage-evidence.ts',
    ]);
  });
});

function srcFiles(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return srcFiles(path);
    return entry.name.endsWith('.ts') ? [relative(SRC, path)] : [];
  });
}

function occurrences(pattern: RegExp): string[] {
  return srcFiles().flatMap((file) => [...readFileSync(join(SRC, file), 'utf8').matchAll(pattern)].map((match) => `${file}: ${match[0]}`)).sort();
}

const tally = (entries: string[]) => entries.reduce<Record<string, number>>((counts, entry) => ({ ...counts, [entry]: (counts[entry] ?? 0) + 1 }), {});

describe('Pi Codex config keys stay their own (r5.1 C2, I4)', () => {
  it('only pi-codex-observation names a pi.codex key', () => {
    assert.deepEqual([...new Set(occurrences(/pi\.codex\b/g).map((entry) => entry.split(':')[0]))], ['pi-codex-observation.ts']);
  });

  it('every computed pi. key is a provider key, and no provider is codex', () => {
    assert.deepEqual(occurrences(/['"]pi\.['"]\s*\+/g), []);
    assert.deepEqual(tally(occurrences(/`pi\.\$\{[^}]*\}/g)), {
      'commands/pi-signals.ts: `pi.${provider}': 2,
      'commands/report-cutover.ts: `pi.${provider}': 3,
      'cswap-retire.ts: `pi.${provider}': 3,
      'lifecycle.ts: `pi.${provider}': 1,
      'migration.ts: `pi.${this.provider}': 1,
      'pi-gate.ts: `pi.${provider}': 3,
      'pi-migrate.ts: `pi.${provider}': 7,
      'pi-placeholder.ts: `pi.${provider}': 1,
      'single-consume.ts: `pi.${provider}': 1,
    });
    assert.equal((PI_PROVIDERS as readonly string[]).includes('codex'), false);
  });

  it('the pi. config scans are the reviewed two', () => {
    assert.deepEqual(occurrences(/LIKE 'pi\.[^']*'/g), [
      "codex-restore-baseline.ts: LIKE 'pi.%'",
      "cswap-undo.ts: LIKE 'pi.%.state'",
    ]);
  });
});
