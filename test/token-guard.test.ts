import '../test-support/runtime-guard';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';

import {
  INTERACTIVE_PI_PROCESS_TITLE,
  isNodeProcessTitle,
  psParent,
  tokenCallAllowed,
  type ParentProcess,
  type PsBinary,
} from '../src/token-guard';
import type { PiRpcParent } from '../src/pi-rpc-guard';
import { createCommandContext, runExecutingCommand } from '../src/app';
import { MockKeychain, QLB_KEYCHAIN_ACCOUNT, qlbKeychainService } from '../src/keychain';
import { resolve as resolveKimi } from '../src/token/kimi-coding';
import { resolve as resolveOpenRouter } from '../src/token/openrouter';
import { resolve as resolveXai } from '../src/token/xai';

const CODE_INJECTING_FORMS = [
  '-r /tmp/preload.js', '-r/tmp/preload.js', '--require /tmp/preload.js', '--require=/tmp/preload.js',
  '-e process.exit(0)', '-eprocess.exit(0)', '--eval process.exit(0)', '--eval=process.exit(0)',
  '-p process.version', '-pprocess.version', '--print process.version', '--print=process.version',
  '--import /tmp/preload.mjs', '--import=/tmp/preload.mjs',
  '--loader /tmp/loader.mjs', '--loader=/tmp/loader.mjs',
  '--experimental-loader /tmp/loader.mjs', '--experimental-loader=/tmp/loader.mjs',
  '--env-file /tmp/env', '--env-file=/tmp/env', '--env-file-if-exists /tmp/env', '--env-file-if-exists=/tmp/env',
  '--experimental-config-file /tmp/cfg.json', '--experimental-config-file=/tmp/cfg.json', '--experimental-default-config-file',
  '-i', '--interactive', '-',
];

function readerShapes(): Array<(command: string) => PiRpcParent> {
  const node = realpathSync(process.execPath);
  return [
    function psParentShape(command: string): PiRpcParent {
      return { comm: 'node', ucomm: 'node', command };
    },
    function linuxParentShape(command: string): PiRpcParent {
      return { comm: 'node', ucomm: basename(node), command, textExecutable: node };
    },
  ];
}

function fakePiScript(): { root: string; script: string } {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-token-guard-'));
  const root = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent');
  const script = join(root, 'dist', 'bundle', 'host.js');
  mkdirSync(join(root, 'dist', 'bundle'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent' }));
  writeFileSync(script, '#!/usr/bin/env node\n');
  chmodSync(script, 0o755);
  return { root: realpathSync(root), script: realpathSync(script) };
}

describe('S30 token-call guard', () => {
  it('resolves only the QLB-owned default credential for each supported provider', () => {
    const keychain = new MockKeychain();
    keychain.setSync(qlbKeychainService('xai', 'default'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify({ access: 'fake-xai-access', refresh: 'fake-xai-refresh', expires: 123 }));
    keychain.setSync(qlbKeychainService('kimi-coding', 'default'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify({ access: 'fake-kimi-access', refresh: 'fake-kimi-refresh', expires: 456 }));
    keychain.setSync(qlbKeychainService('openrouter', 'default'), QLB_KEYCHAIN_ACCOUNT, JSON.stringify({ type: 'api-key', access: 'fake-openrouter-key' }));

    assert.deepEqual(resolveXai({ keychain }), { token: 'fake-xai-access', accountId: 'default', expiresAt: 123, source: 'keychain' });
    assert.deepEqual(resolveKimi({ keychain }), { token: 'fake-kimi-access', accountId: 'default', expiresAt: 456, source: 'keychain' });
    assert.deepEqual(resolveOpenRouter({ keychain }), { token: 'fake-openrouter-key', accountId: 'default', source: 'keychain' });

    const wrongAccount = new MockKeychain();
    wrongAccount.setSync(qlbKeychainService('xai', 'default'), 'default', JSON.stringify({ access: 'fake-wrong-account' }));
    assert.throws(() => resolveXai({ keychain: wrongAccount }), /credential unavailable/);
  });

  it('requires the Pi marker, Node direct parent, Pi dist script, and a non-TTY', () => {
    const { root, script } = fakePiScript();
    const parent = () => ({ comm: 'node', command: `node ${script}` });
    const base = { parent, piPackageRoot: () => root, isTty: () => false };

    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, base), true);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { ...base, parent: () => ({ comm: 'node', command: `${process.execPath} ${script}` }) }), true);
    assert.equal(tokenCallAllowed({}, base), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { ...base, parent: () => ({ comm: 'node', command: 'node /tmp/not-pi.js' }) }), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { ...base, parent: () => ({ comm: 'node', command: `node /tmp/other.js ${script}` }) }), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { ...base, parent: () => ({ comm: 'node', command: `node -r ${script} /tmp/x.js` }) }), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { ...base, parent: () => ({ comm: 'python3', command: `python3 ${script}` }) }), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { ...base, isTty: () => true }), false);

    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1', QLB_PI_PACKAGE_ROOT: root }, {
      parent,
      isTty: () => false,
    }), true);
  });

  it('accepts interactive Pi after process.title replaces argv with pi and ucomm stays node', () => {
    const { root, script } = fakePiScript();
    const interactive: ParentProcess = {
      comm: INTERACTIVE_PI_PROCESS_TITLE,
      ucomm: 'node',
      command: 'pi',
    };
    const base = {
      parent: () => interactive,
      piPackageRoot: () => root,
      isTty: () => false,
    };

    assert.equal(isNodeProcessTitle(interactive, INTERACTIVE_PI_PROCESS_TITLE), true);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, base), true);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
      ...base,
      parent: () => ({ comm: 'pi', ucomm: '/usr/local/bin/node', command: 'pi' }),
    }), true);
    assert.equal(tokenCallAllowed({}, base), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, { ...base, isTty: () => true }), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
      ...base,
      piPackageRoot: () => null,
    }), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1', QLB_PI_PACKAGE_ROOT: join(root, 'missing') }, {
      parent: () => interactive,
      isTty: () => false,
    }), false);

    const refused: ParentProcess[] = [
      { comm: 'pi', command: 'pi' },
      { comm: 'pi', ucomm: 'pi', command: 'pi' },
      { comm: 'pi', ucomm: 'bash', command: 'pi' },
      { comm: 'zsh', ucomm: 'zsh', command: 'pi' },
      { comm: 'Pi', ucomm: 'node', command: 'Pi' },
      { comm: 'pi', ucomm: 'node', command: 'pi --provider anthropic' },
      { comm: 'pi', ucomm: '/usr/local/bin/node', command: `node -r /tmp/preload.js ${script}` },
      { comm: 'node', ucomm: 'node', command: `node -e process.exit(0) ${script}` },
      { comm: 'pi-rpc', ucomm: 'node', command: 'pi-rpc' },
    ];
    for (const parent of refused) {
      assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
        ...base,
        parent: () => parent,
      }), false, `${parent.comm} ${parent.ucomm ?? ''} ${parent.command}`);
    }
  });

  it('accepts an extra retitle only when argv is exactly that title and the executable is node', () => {
    const { root } = fakePiScript();
    const rpc: ParentProcess = { comm: 'pi-rpc', ucomm: 'node', command: 'pi-rpc' };
    const base = {
      parent: () => rpc,
      piPackageRoot: () => root,
      isTty: () => false,
      retitledProcessTitles: ['pi-rpc'],
    };

    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, base), true);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
      ...base,
      parent: () => ({ ...rpc, ucomm: 'python3' }),
    }), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
      ...base,
      parent: () => ({ ...rpc, command: 'pi-rpc --eval code' }),
    }), false);
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
      ...base,
      retitledProcessTitles: ['node', 'pi-rpc --eval'],
    }), false);
    assert.equal(isNodeProcessTitle({ comm: 'node', ucomm: 'node', command: 'node' }, 'node'), false);
  });

  it('refuses every code-injecting or preload Node option form, before or after the script', () => {
    const { root, script } = fakePiScript();
    const withCommand = (command: string) => ({
      parent: () => ({ comm: 'node', command: `node ${command}` }),
      piPackageRoot: () => root,
      isTty: () => false,
    });

    for (const form of CODE_INJECTING_FORMS) {
      assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, withCommand(`${form} ${script}`)), false, `${form} before`);
      assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, withCommand(`${script} ${form}`)), false, `${form} after`);
    }
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, withCommand(`- ${script}`)), false, 'a script read from stdin');
  });

  it('refuses any Node option before the script, so an option cannot name the Pi script while Node runs a decoy', () => {
    const { root, script } = fakePiScript();
    const decoy = join(mkdtempSync(join(tmpdir(), 'qlb-token-guard-decoy-')), 'decoy.js');
    for (const shape of readerShapes()) {
      const allowed = (command: string) => tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
        parent: () => shape(command),
        piPackageRoot: () => root,
        isTty: () => false,
      });
      assert.equal(allowed(`node ${script}`), true, `${shape.name}: the script alone`);
      assert.equal(allowed(`node -- ${script}`), true, `${shape.name}: -- ends the options`);
      assert.equal(allowed(`node ${script} --mode rpc --provider anthropic`), true, `${shape.name}: Pi's own arguments`);
      for (const command of [
        `node --diagnostic-dir ${script} ${decoy}`,
        `node --report-dir ${script} ${decoy}`,
        `node --max-old-space-size=64 ${script}`,
        `node --inspect=127.0.0.1:0 ${script}`,
        `node --env-file=/tmp/env ${script}`,
        `node -- --diagnostic-dir ${script}`,
      ]) {
        assert.equal(allowed(command), false, `${shape.name}: ${command}`);
      }
    }
  });

  it('accepts how the installed Pi starts: its bin and RPC entries under a plain node, which Pi retitles before any extension runs', (t) => {
    const located = process.env.QLB_PI_PACKAGE_ROOT;
    if (!located) {
      t.skip('QLB_PI_PACKAGE_ROOT does not name an installed Pi');
      return;
    }
    const root = realpathSync(located);
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    const bin = join(root, manifest.bin.pi);
    assert.equal(readFileSync(bin, 'utf8').split('\n')[0], '#!/usr/bin/env node', 'the pi bin runs under a plain node');
    const rpcClient = readFileSync(join(root, 'dist', 'modes', 'rpc', 'rpc-client.js'), 'utf8');
    assert.match(rpcClient, /spawn\("node", \[cliPath, \.\.\.args\]/, 'the RPC client starts node with the script first');
    // Pi's own -p, -e and -r flags are refused after the script; Pi's setup assigns process.title before main(),
    // so a gate call from an extension sees the title, not these flags.
    assert.match(readFileSync(join(root, 'dist', 'cli', 'setup.js'), 'utf8'), /process\.title = APP_NAME;/);
    assert.match(readFileSync(join(root, 'dist', 'bundle', 'cli-runtime.js'), 'utf8'), /process\.title=APP_NAME/);

    const launches = [
      `node ${bin}`,
      `node ${bin} --provider anthropic --model claude-opus`,
      `node ${bin} --continue`,
      `node ${join(root, 'dist', 'cli.js')} --mode rpc`,
      `node ${join(root, 'dist', 'bundle', 'rpc-entry.js')}`,
      `node ${join(root, 'dist', 'rpc-entry.js')} --mode rpc`,
    ];
    for (const shape of readerShapes()) {
      for (const command of launches) {
        assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1', QLB_PI_PACKAGE_ROOT: root }, {
          parent: () => shape(command),
          isTty: () => false,
        }), true, `${shape.name}: ${command}`);
      }
      assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1', QLB_PI_PACKAGE_ROOT: root }, {
        parent: () => shape(`node --diagnostic-dir ${bin} /tmp/decoy.js`),
        isTty: () => false,
      }), false, `${shape.name}: a decoy behind the bin`);
    }
  });

  it('delivers the S30 credential unredacted but redacts later ordinary stdout', async () => {
    const token = 'xai-test-0123456789abcdef';
    const output: string[] = [];
    const errors: string[] = [];
    const context = {
      ...createCommandContext(),
      stdout: (line: string) => output.push(line),
      stderr: (line: string) => errors.push(line),
    };

    assert.equal(await runExecutingCommand({
      command: {
        name: 'fixture',
        execute: (_args, ctx) => {
          ctx.deliverSecret(token);
          ctx.deliverSecret(token);
          ctx.stdout(token);
          return 0;
        },
      },
      args: [],
    }, context), 0);
    assert.deepEqual(output, [token, token, '[redacted]']);
    assert.deepEqual(errors, []);
  });

  it('limits the unredacted delivery channel to the gate command', () => {
    const commandsDir = join(process.cwd(), 'src', 'commands');
    const users = readdirSync(commandsDir)
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /\bdeliverSecret\(/.test(readFileSync(join(commandsDir, file), 'utf8')));
    assert.deepEqual(users, ['gate.ts']);
  });
});

/** A `ps` that prints `fields` as the `comm=`, `ucomm=` and `command=` columns of any pid. */
function fixturePs(fields: { comm: string; ucomm: string; command: string }): PsBinary {
  const dir = mkdtempSync(join(tmpdir(), 'qlb-fixture-ps-'));
  for (const [name, value] of Object.entries(fields)) writeFileSync(join(dir, name), `${value}\n`);
  const binary = join(dir, 'ps');
  writeFileSync(binary, [
    '#!/bin/sh',
    'for arg in "$@"; do case "$arg" in comm=|ucomm=|command=) exec /bin/cat "$(dirname "$0")/${arg%=}" ;; esac; done',
    'exit 1',
    '',
  ].join('\n'));
  chmodSync(binary, 0o755);
  return { binary, deadlineMs: 10_000 };
}

describe('psParent: what ps shows of an untitled parent', { skip: process.platform === 'win32' && 'runs a shell ps' }, () => {
  it('reads no parent from a command with a space, since ps joins argv words that may hold spaces or quotes', () => {
    const { root, script } = fakePiScript();
    const commands: Array<[string, string]> = [
      ['one word that climbs from the script to a decoy', `node ${script} /../../../../tmp/decoy`],
      ['a lone double quote naming a file in the cwd', `node " ${script}`],
      ['a quoted relative path', `node '${script}'`],
      ['a file named for the script, a space and more', `node ${script} x.js`],
      ['Node running the script, which may still be one argv word', `node ${script} --mode rpc`],
      ['an absolute Node running the script', `${process.execPath} ${script}`],
    ];
    for (const [label, command] of commands) {
      const ps = fixturePs({ comm: 'node', ucomm: 'node', command });
      assert.equal(psParent(4242, ps), null, label);
      assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
        parent: () => psParent(4242, ps),
        piPackageRoot: () => root,
        isTty: () => false,
      }), false, label);
    }
  });

  it('still reads a titled parent, which is how every Pi from 1.4.0 shows itself to the gate', () => {
    const { root } = fakePiScript();
    for (const title of ['pi', 'pi-rpc']) {
      const parent = { comm: title, ucomm: 'node', command: title };
      assert.deepEqual(psParent(4242, fixturePs(parent)), parent, title);
    }
    assert.equal(tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1' }, {
      parent: () => psParent(4242, fixturePs({ comm: 'pi', ucomm: 'node', command: 'pi' })),
      piPackageRoot: () => root,
      isTty: () => false,
    }), true);
  });
});

describe('S30 token-call guard on a live interactive parent', { skip: process.platform === 'win32' && 'reads ps or /proc' }, () => {
  const PARENT_THAT_SPAWNS_PROBE = [
    "const { spawn } = require('node:child_process');",
    'const probe = JSON.parse(process.env.PROBE);',
    "const child = spawn(process.execPath, probe.args, { env: probe.env, stdio: ['ignore', 'pipe', 'inherit'] });",
    'child.stdout.pipe(process.stdout);',
    "child.on('close', (code) => process.exit(code === null ? 1 : code));",
    '',
  ].join('\n');
  const DECOY = `process.stdout.write('decoy;');\n${PARENT_THAT_SPAWNS_PROBE}`;

  async function verdict(root: string, home: string, args: string[], stdin?: string): Promise<string> {
    const probe = {
      args: [
        '--require', join(__dirname, '..', 'test-support', 'linux-port-open.js'),
        '-e', `process.stdout.write(require(${JSON.stringify(join(__dirname, '..', 'src', 'token-guard.js'))}).tokenCallAllowed({ QLB_PI_TOKEN_CALL: '1', QLB_PI_PACKAGE_ROOT: ${JSON.stringify(root)} }) ? 'allowed' : 'refused')`,
      ],
      env: { PATH: '/usr/bin:/bin', HOME: home, QLB_TEST_MODE: '1', QLB_HOME: home },
    };
    const parent = spawn(process.execPath, args, {
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'inherit'],
      env: { PATH: '/usr/bin:/bin', HOME: home, PROBE: JSON.stringify(probe) },
    });
    if (stdin !== undefined) parent.stdin?.end(stdin);
    let out = '';
    parent.stdout?.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
    const [code] = await once(parent, 'close');
    assert.equal(code, 0, out);
    return out;
  }

  it('lets Node running the Pi dist script through, and refuses a parent whose Node runs something else', async () => {
    const { root, script } = fakePiScript();
    writeFileSync(script, PARENT_THAT_SPAWNS_PROBE);
    const dir = mkdtempSync(join(tmpdir(), 'qlb-token-guard-live-'));
    const home = mkdtempSync(join(tmpdir(), 'qlb-token-guard-home-'));
    const decoy = join(dir, 'decoy.js');
    const preload = join(dir, 'preload.js');
    const envFile = join(dir, 'env');
    writeFileSync(decoy, DECOY);
    writeFileSync(preload, "process.stdout.write('decoy;');\n");
    writeFileSync(envFile, `NODE_OPTIONS=--require ${preload}\n`);
    const configFile = join(dir, 'node.config.json');
    writeFileSync(configFile, JSON.stringify({ nodeOptions: { require: [preload] } }));
    writeFileSync(`${script} x.js`, DECOY);
    // Linux reads the exact argv from /proc. ps joins argv with spaces, so it shows no untitled parent exactly.
    const untitled = process.platform === 'linux' ? 'allowed' : 'refused';
    try {
      assert.equal(await verdict(root, home, [script]), untitled, 'the script alone');
      assert.equal(await verdict(root, home, ['--', script]), untitled, '-- before the script');
      assert.equal(await verdict(root, home, [`${script} ${'/..'.repeat(script.split('/').length)}${decoy}`]), 'decoy;refused',
        'one argv word that climbs from the script to a decoy');
      assert.equal(await verdict(root, home, [`${script} x.js`]), 'decoy;refused', 'a file named for the script, a space and more');
      assert.equal(await verdict(root, home, ['--diagnostic-dir', script, decoy]), 'decoy;refused', 'an option naming the script');
      assert.equal(await verdict(root, home, ['--max-old-space-size=64', script]), 'refused', 'an option before the script');
      assert.equal(await verdict(root, home, [script, '--env-file', envFile]), 'decoy;refused', '--env-file after the script');
      assert.equal(await verdict(root, home, [script, `--env-file-if-exists=${envFile}`]), 'decoy;refused', '--env-file-if-exists after the script');
      assert.equal(await verdict(root, home, [script, `--experimental-config-file=${configFile}`]), 'decoy;refused', '--experimental-config-file after the script');
      assert.equal(await verdict(root, home, ['-', script], DECOY), 'decoy;refused', 'a program read from stdin');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
