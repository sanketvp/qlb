#!/usr/bin/env node
'use strict';
// Usage: node scripts/check-flow-backend-log.cjs <tap log of the test run>
// Fails unless the run used the Linux file store and every bound flow reported its verified read-back.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const { BOUND_FLOWS } = require(join(__dirname, '..', 'dist-test', 'test-support', 'bound-flows.js'));

const logPath = process.argv[2];
if (!logPath) {
  console.error('usage: check-flow-backend-log.cjs <log>');
  process.exit(2);
}
const lines = readFileSync(logPath, 'utf8').split('\n').map((line) => line.trim());
const problems = [];
if (!lines.includes('# flow backend: linux-file')) problems.push('no "flow backend: linux-file" line');
const verified = new Set(lines.flatMap((line) => {
  const match = /^# flow-backend-verified: (\S+)$/.exec(line);
  return match ? [match[1]] : [];
}));
for (const id of BOUND_FLOWS) if (!verified.has(id)) problems.push(`flow ${id} did not report a verified read-back`);
if (problems.length > 0) {
  for (const problem of problems) console.error(`check-flow-backend-log: ${problem}`);
  process.exit(1);
}
console.log(`check-flow-backend-log: linux-file, ${BOUND_FLOWS.length} flows verified`);
