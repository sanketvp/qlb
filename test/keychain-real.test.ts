import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { execFileSync, execFileSync as runFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { MacosKeychainBackend, defaultKeychainHelperPath } from '../src/keychain';

describe('Swift Keychain helper against real Keychains', () => {
  it('compiles the helper and self-tests only a disposable Keychain', {
    // Opt-in only: ordinary test runs must not access any real Keychain.
    skip: process.env.QLB_REAL_KEYCHAIN_TESTS !== '1' || !existsSync('/usr/bin/swiftc'),
  }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-keychain-helper-selftest-'));
    const keychain = join(dir, 't.keychain-db');
    const binary = join(dir, 'qlb-keychain-helper');
    const password = randomBytes(24).toString('hex');
    try {
      runFile('/usr/bin/security', ['create-keychain', '-p', password, keychain], { stdio: 'ignore' });
      runFile('/usr/bin/security', ['unlock-keychain', '-p', password, keychain], { stdio: 'ignore' });
      runFile('/usr/bin/swiftc', ['-o', binary, 'native/keychain-helper/main.swift'], { stdio: 'ignore' });
      runFile(binary, ['--keychain', keychain, 'selftest', `qlb-test-a2b-${randomBytes(8).toString('hex')}`], {
        stdio: 'ignore', timeout: 5_000,
      });
    } finally {
      try { runFile('/usr/bin/security', ['delete-keychain', keychain], { stdio: 'ignore' }); } catch { /* cleanup */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an empty payload for both set forms before touching a disposable Keychain', {
    // Opt-in only: ordinary test runs must not access any real Keychain.
    skip: process.env.QLB_REAL_KEYCHAIN_TESTS !== '1' || !existsSync('/usr/bin/swiftc'),
  }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-keychain-helper-empty-'));
    const keychain = join(dir, 't.keychain-db');
    const missing = join(dir, 'missing.keychain-db');
    const binary = join(dir, 'qlb-keychain-helper');
    const password = randomBytes(24).toString('hex');
    const service = `qlb-test-empty-${randomBytes(8).toString('hex')}`;
    const account = 'qlb';
    const helper = (keychainPath: string, args: string[], input: string) =>
      spawnSync(binary, ['--keychain', keychainPath, ...args], { input, encoding: 'utf8', timeout: 5_000 });
    const stored = () => runFile('/usr/bin/security', [
      'find-generic-password', '-a', account, '-s', service, '-w', keychain,
    ], { encoding: 'utf8', timeout: 5_000 }).replace(/\n$/, '');
    const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
    const assertEmptyPayload = (result: ReturnType<typeof helper>) => {
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, 'qlb-keychain-helper: empty payload\n');
    };
    try {
      runFile('/usr/bin/swiftc', ['-o', binary, 'native/keychain-helper/main.swift'], { stdio: 'ignore' });
      runFile('/usr/bin/security', ['create-keychain', '-p', password, keychain], { stdio: 'ignore' });
      runFile('/usr/bin/security', ['unlock-keychain', '-p', password, keychain], { stdio: 'ignore' });
      const seed = randomBytes(16).toString('hex');
      const seeded = helper(keychain, ['set', service, account], seed);
      assert.equal(seeded.status, 0, seeded.stderr);
      assert.equal(stored(), seed);

      // (b) Neither form overwrites an existing item with zero bytes.
      assertEmptyPayload(helper(keychain, ['set', service, account], ''));
      assert.equal(stored(), seed);
      assertEmptyPayload(helper(keychain, ['set', '--if-sha256', sha256(seed), service, account], ''));
      assert.equal(stored(), seed);

      // (a) The payload is validated before the requested keychain is opened. This runs after (b)
      // on purpose: SecKeychainOpen accepts a missing path, and an unguarded plain `set` then adds
      // the item to the default keychain. A regression must fail above, in the disposable keychain.
      assertEmptyPayload(helper(missing, ['set', '--if-sha256', sha256(seed), service, account], ''));
      assertEmptyPayload(helper(missing, ['set', service, account], ''));
      assert.equal(existsSync(missing), false);

      // (c) A nonempty write still succeeds, so the fixture can observe a change.
      const next = randomBytes(16).toString('hex');
      const updated = helper(keychain, ['set', '--if-sha256', sha256(seed), service, account], next);
      assert.equal(updated.status, 0, updated.stderr);
      assert.equal(stored(), next);
    } finally {
      try { runFile('/usr/bin/security', ['delete-keychain', keychain], { stdio: 'ignore' }); } catch { /* cleanup */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed for missing requested Keychains without creating login items', {
    // Opt-in only: cleanup covers a regression that writes to the login Keychain.
    skip: process.env.QLB_REAL_KEYCHAIN_TESTS !== '1' || !existsSync('/usr/bin/swiftc'),
  }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-keychain-helper-missing-'));
    const missing = join(dir, 'missing.keychain-db');
    const relative = 'relative.keychain-db';
    const binary = join(dir, 'qlb-keychain-helper');
    const account = 'qlb';
    const services = [
      `qlb-test-missing-set-${randomBytes(8).toString('hex')}`,
      `qlb-test-missing-cas-${randomBytes(8).toString('hex')}`,
    ];
    const helper = (args: string[], input: string) =>
      spawnSync(binary, ['--keychain', missing, ...args], { input, encoding: 'utf8', timeout: 5_000 });
    const relativeHelper = (args: string[]) =>
      spawnSync(binary, ['--keychain', relative, ...args], { cwd: dir, encoding: 'utf8', timeout: 5_000 });
    const loginItemExists = (service: string) =>
      spawnSync('/usr/bin/security', ['find-generic-password', '-a', account, '-s', service], {
        encoding: 'utf8', stdio: 'ignore', timeout: 5_000,
      }).status === 0;
    try {
      runFile('/usr/bin/swiftc', ['-o', binary, 'native/keychain-helper/main.swift'], { stdio: 'ignore' });
      writeFileSync(join(dir, relative), 'not a keychain');

      const relativeCanary = relativeHelper(['probe-read', services[0]!, account]);
      assert.equal(relativeCanary.status, 1);
      assert.equal(relativeCanary.stderr, 'qlb-keychain-helper: could not open requested keychain\n');

      const plain = helper(['set', services[0]!, account], randomBytes(16).toString('hex'));
      assert.equal(plain.status, 1);
      assert.equal(plain.stderr, 'qlb-keychain-helper: could not open requested keychain\n');
      const cas = helper(['set', '--if-sha256', '0'.repeat(64), services[1]!, account], randomBytes(16).toString('hex'));
      assert.equal(cas.status, 1);
      assert.equal(cas.stderr, 'qlb-keychain-helper: could not open requested keychain\n');
      assert.equal(existsSync(missing), false);
      for (const service of services) assert.equal(loginItemExists(service), false);
    } finally {
      for (const service of services) {
        spawnSync('/usr/bin/security', ['delete-generic-password', '-a', account, '-s', service], {
          stdio: 'ignore', timeout: 5_000,
        });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds twice with one stable identity in a disposable Keychain', {
    skip: process.env.QLB_REAL_KEYCHAIN_TESTS !== '1' || !existsSync('/usr/bin/swiftc'),
  }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'qlb-keychain-helper-build-'));
    const keychain = join(dir, 't.keychain-db');
    const output = join(dir, 'qlb-keychain-helper');
    const password = randomBytes(24).toString('hex');
    const previous = join(dir, 'helper-prev');
    const env = { ...process.env, QLB_HELPER_PREVIOUS_DIR: previous };
    const hashes = () => runFile('/usr/bin/security', [
      'find-certificate', '-c', 'QLB Keychain Helper', '-a', '-Z', keychain,
    ], { encoding: 'utf8' }).match(/SHA-1 hash:\s*([0-9A-Fa-f]{40})/)?.[1];
    try {
      runFile('/usr/bin/security', ['create-keychain', '-p', password, keychain], { stdio: 'ignore' });
      runFile('/usr/bin/security', ['unlock-keychain', '-p', password, keychain], { stdio: 'ignore' });
      runFile(process.execPath, ['scripts/build-helper.mjs', '--keychain', keychain, '--no-trust', '--out', output], { env, stdio: 'ignore', timeout: 30_000 });
      const first = hashes();
      runFile(process.execPath, ['scripts/build-helper.mjs', '--keychain', keychain, '--no-trust', '--out', output], { env, stdio: 'ignore', timeout: 30_000 });
      assert.equal(hashes(), first);
      assert.ok(first);
      const details = spawnSync('/usr/bin/codesign', ['-d', '-r-', output], { encoding: 'utf8' });
      assert.equal(details.status, 0);
      assert.match(`${details.stdout}\n${details.stderr}`, new RegExp(first!, 'i'));
    } finally {
      try { runFile('/usr/bin/security', ['delete-keychain', keychain], { stdio: 'ignore' }); } catch { /* cleanup */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('round-trips a 16 KiB disposable value through the real Keychain', {
    skip: process.env.QLB_REAL_KEYCHAIN_TESTS !== '1' || process.platform !== 'darwin',
  }, () => {
    const helper = defaultKeychainHelperPath();
    assert.equal(existsSync(helper), true, 'run npm run build:helper first');
    const service = `qlb-test-a2b-${randomBytes(8).toString('hex')}`;
    const account = 'qlb';
    const payload = randomBytes(8 * 1024).toString('hex');
    try {
      new MacosKeychainBackend({ helperPath: helper }).setSync(service, account, payload);
      const read = execFileSync('/usr/bin/security', [
        'find-generic-password', '-a', account, '-s', service, '-w',
      ], { encoding: 'utf8', timeout: 5_000 }).replace(/\n$/, '');
      assert.equal(read, payload);
    } finally {
      try {
        execFileSync(helper, ['delete', service, account], {
          encoding: 'utf8', timeout: 5_000, stdio: 'ignore',
        });
      } catch {
        // Preserve the assertion failure; cleanup is best effort for a disposable item.
      }
    }
  });
});
