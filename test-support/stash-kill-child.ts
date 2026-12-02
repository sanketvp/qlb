import './runtime-guard';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Runs one stash writer and SIGKILLs itself right after its Nth storage step.
const [writer, home, keychainPath, killAfterText, keychain, countPath] = process.argv.slice(2);
const killAfter = Number(killAfterText);
let steps = 0;

function step(): void {
  steps += 1;
  if (steps === killAfter) process.kill(process.pid, 'SIGKILL');
}

type Async = (...args: never[]) => Promise<unknown>;

function counted<T extends Async>(original: T): T {
  return (async function (this: unknown, ...args: Parameters<T>) {
    const result = await original.apply(this, args);
    step();
    return result;
  }) as T;
}

async function instrument(): Promise<void> {
  const handle = await (require('node:fs/promises') as typeof import('node:fs/promises')).open(home, 'r');
  const prototype = Object.getPrototypeOf(handle) as Record<string, Async>;
  await handle.close();
  for (const name of ['writeFile', 'sync', 'close']) prototype[name] = counted(prototype[name]!);
  const fsPromises = require('node:fs/promises') as Record<string, Async>;
  for (const name of ['open', 'link', 'rename', 'rm', 'unlink', 'mkdir', 'chmod']) fsPromises[name] = counted(fsPromises[name]!);
}

async function main(): Promise<void> {
  await instrument();
  const support = require('./stash-kill') as typeof import('./stash-kill');
  const backend = new support.StashKillKeychain(keychainPath, { failUnclaimedWrites: keychain === 'fails', afterWrite: step });
  if (writer === 'anthropic') {
    const { ClaudeSlots, InMemoryClaudeSlotRepository } = require('../src/cc-slots') as typeof import('../src/cc-slots');
    const slots = new ClaudeSlots({
      backend, repository: new InMemoryClaudeSlotRepository(), stashDir: join(home, '.qlb', 'unclaimed'), now: () => support.NOW,
    });
    await slots.stashUnclaimed(support.STASH_ID, support.ANTHROPIC_SUCCESSOR, support.ANTHROPIC_CONSUMED, 'account-a');
  } else {
    const { persistStash } = require('../src/single-stash') as typeof import('../src/single-stash');
    await persistStash('xai', support.SINGLE_SUCCESSOR, support.SINGLE_CONSUMED, backend, { home, now: () => support.NOW });
  }
  writeFileSync(countPath, String(steps));
}

main().catch((error: unknown) => {
  process.stderr.write(`stash-kill-child failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  process.exitCode = 1;
});
