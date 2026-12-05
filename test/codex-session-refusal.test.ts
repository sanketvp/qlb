import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  CODEX_SESSION_LOG_PROFILES,
  codexSessionEvidence,
  installedCodexVersion,
} from '../src/codex-session-refusal';

describe('Codex session-refusal evidence (D33)', () => {
  it('an unpinned or unknown Codex version is unavailable', () => {
    assert.deepEqual(codexSessionEvidence(null), { status: 'unavailable', gaps: ['version-unpinned'] });
    assert.deepEqual(codexSessionEvidence('9.9.9'), { status: 'unavailable', gaps: ['version-unpinned'] });
  });

  it('Codex 0.174.0 shows no row for a refusal after a switch to another account, and cannot tie, keep, read or cover one', () => {
    assert.deepEqual(codexSessionEvidence('0.174.0'), {
      status: 'unavailable',
      gaps: ['refusal-rows-unconfirmed', 'rows-untied', 'retention-unproven', 'idle-refusal-unproven', 'log-unreadable', 'coverage-unproven'],
    });
  });

  it('every pinned Codex version lacks at least one fact, so none can clear session-refusal-unobserved', () => {
    assert.ok(Object.keys(CODEX_SESSION_LOG_PROFILES).length > 0);
    for (const version of Object.keys(CODEX_SESSION_LOG_PROFILES)) {
      const evidence = codexSessionEvidence(version);
      assert.equal(evidence.status, 'unavailable');
      assert.ok(evidence.gaps.length > 0, version);
      assert.ok(!evidence.gaps.includes('version-unpinned'), version);
    }
  });
});

describe('installedCodexVersion', () => {
  function cask(manifest: unknown) {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'qlb-codex-cask-')));
    const binary = join(root, '0.174.0', 'bin', 'codex');
    mkdirSync(join(root, '0.174.0', 'bin'), { recursive: true });
    writeFileSync(binary, '');
    if (manifest !== undefined) {
      writeFileSync(join(root, '0.174.0', 'codex-package.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
    }
    return { root, binary };
  }

  it('reads the version from the codex-package.json that names this binary as its entrypoint', () => {
    const f = cask({ version: '0.174.0', entrypoint: 'bin/codex' });
    try {
      assert.equal(installedCodexVersion(f.binary), '0.174.0');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('reads no version without a manifest that owns the binary and names a plain version', () => {
    for (const manifest of [
      undefined,
      'not json',
      { version: '0.174.0', entrypoint: 'bin/other' },
      { version: '0.174.0' },
      { version: '0.174.0-alpha.1', entrypoint: 'bin/codex' },
      { version: 174, entrypoint: 'bin/codex' },
    ]) {
      const f = cask(manifest);
      try {
        assert.equal(installedCodexVersion(f.binary), null, JSON.stringify(manifest));
      } finally {
        rmSync(f.root, { recursive: true, force: true });
      }
    }
    assert.equal(installedCodexVersion(null), null);
  });
});
