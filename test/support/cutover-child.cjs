// Runs one `qlb cutover` subcommand in its own process, so a test can kill it or let it die.
// argv[2]: { root, args, behaviors: { <agent step>: 'die' | 'hang' | { ok, code } } }
const { join } = require('node:path');
const { runExecutingCommand } = require('../../dist-test/src/app.js');
const { createCutoverCommand } = require('../../dist-test/src/commands/cutover.js');
const { defaultConfig } = require('../../dist-test/src/config.js');

const { root, args, behaviors } = JSON.parse(process.argv[2]);
const step = (name) => async () => {
  const behavior = behaviors[name] ?? { ok: true };
  console.error(`agent:${name}`);
  if (behavior === 'die') process.kill(process.pid, 'SIGKILL');
  if (behavior === 'hang' || behavior === 'die') return new Promise(() => setInterval(() => {}, 1_000));
  return behavior;
};
const agent = Object.fromEntries(['bootout', 'disable', 'movePlist', 'restorePlist', 'drain'].map((name) => [name, step(name)]));
const config = { ...defaultConfig(root), dbPath: join(root, 'qlb.db') };

runExecutingCommand({ command: createCutoverCommand({ makeAgent: () => agent }), args }, {
  stdout: (line) => console.log(line),
  stderr: (line) => console.log(line),
  env: { QLB_TEST_MODE: '1', QLB_HOME: root, HOME: root },
  config,
  loadConfig: () => config,
  home: root,
  registerSecret: () => {},
  deliverSecret: () => {},
  knownSecrets: () => [],
}).then((code) => process.exit(code));
