import './runtime-guard';

import { ownStartTime } from '../src/process-sighting';

/** Reads this process's start time twice, for a parent that puts a fake `ps` alone on PATH, and prints both as JSON. */
void (async () => {
  const first = await ownStartTime();
  const second = await ownStartTime();
  process.stdout.write(`${JSON.stringify([first, second])}\n`);
})();
