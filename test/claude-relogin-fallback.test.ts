import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { claudeSlotsCheck } from '../src/checks/claude-slots';
import { CLAUDE_RELOGIN_FALLBACK } from '../src/claude-login-expiry';
import { openStore } from '../src/store';

const FALLBACK = 'if qlb auto switched accounts before you ran it, run qlb doctor; it names the restore-unclaimed command';

describe('every Claude re-login instruction names the stash fallback (SAN-343)', () => {
  it('uses the owner wording', () => {
    assert.equal(CLAUDE_RELOGIN_FALLBACK, FALLBACK);
  });

  it('claude:slots tells the owner where to look if qlb auto switched before the re-login', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'qlb-relogin-fallback-')), 'qlb.db');
    openStore(dbPath).close();
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(`INSERT INTO claude_slots (account_id, config_json, dead, dead_reason, added_at)
        VALUES ('zq-dead', '{}', 1, 'invalid_grant', 0)`).run();
    } finally {
      db.close();
    }
    const row = claudeSlotsCheck(dbPath, 'cutover');
    assert.equal(row.level, 'FAIL');
    assert.ok(row.message.endsWith(`qlb claude add --replace <id>; ${FALLBACK}`), row.message);
  });

  it('no source line prints claude add --replace without the fallback', () => {
    const srcDir = join(__dirname, '..', '..', 'src');
    const lines: string[] = [];
    const missing: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { walk(path); continue; }
        if (!entry.name.endsWith('.ts')) continue;
        readFileSync(path, 'utf8').split('\n').forEach((line, index) => {
          if (!line.includes('claude add --replace')) return;
          const where = `${path.slice(srcDir.length + 1)}:${index + 1}`;
          lines.push(where);
          if (!line.includes('CLAUDE_RELOGIN_FALLBACK')) missing.push(where);
        });
      }
    };
    walk(srcDir);
    assert.ok(lines.length > 0);
    assert.deepEqual(missing, []);
  });
});
