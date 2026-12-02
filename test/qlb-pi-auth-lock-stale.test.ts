import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';

import { resolvePiPackageRoot } from '../src/pi-integration';
import { PI_AUTH_LOCK_STALE_MS } from '../src/pi-migrate';

const PI_ROOT = process.env.QLB_TEST_PI_ROOT ?? resolvePiPackageRoot() ?? '/nonexistent-pi';

function bundleSource(): string {
  const bin = (JSON.parse(readFileSync(join(PI_ROOT, 'package.json'), 'utf8')) as { bin: { pi: string } }).bin.pi;
  const bundleDir = join(PI_ROOT, bin, '..');
  return readdirSync(bundleDir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.js'))
    .map((name) => readFileSync(join(bundleDir, name), 'utf8'))
    .join('\n');
}

function assertPiLockPins(source: string): void {
  const asyncLocks = [...source.matchAll(/\.lock\(this\.authPath,\{([^}]*)\}/g)].map((match) => match[1]);
  const syncLocks = [...source.matchAll(/lockSync\(path(?:,\{([^}]*)\})?\)/g)].map((match) => match[1] ?? '');
  const defaultStale = [...source.matchAll(/\{stale:([\de]+),update:null,/g)].map((match) => Number(match[1]));
  assert.ok(asyncLocks.length > 0 && syncLocks.length > 0 && defaultStale.length > 0, `pi bundle under ${PI_ROOT}`);
  for (const options of asyncLocks) {
    assert.equal(Number(/stale:([\de]+)(?:,|$)/.exec(options)?.[1]), PI_AUTH_LOCK_STALE_MS, options);
    assert.doesNotMatch(options, /update:/);
  }
  for (const options of syncLocks) assert.doesNotMatch(options, /stale:/);
  for (const stale of defaultStale) assert.ok(stale > 0 && stale <= PI_AUTH_LOCK_STALE_MS, String(stale));
}

it('judges an unrecorded auth.json lock stale no sooner than the pi binary judges its own', () => {
  assertPiLockPins(bundleSource());
});

it('refuses a pinned stale time that only starts with the expected number', () => {
  const bundle = (stale: string) => `x.lock(this.authPath,{stale:${stale},retries:5});lockSync(path);o={stale:1e4,update:null,};`;
  assert.doesNotThrow(() => assertPiLockPins(bundle(String(PI_AUTH_LOCK_STALE_MS))));
  assert.throws(() => assertPiLockPins(bundle(`${PI_AUTH_LOCK_STALE_MS}+1`)));
  assert.throws(() => assertPiLockPins(bundle('3e4+1')));
});
