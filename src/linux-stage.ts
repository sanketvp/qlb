import { parseVerifyL13Args } from './codex-verify-l13-args';

/** How far the Linux port is open. G13a sets `m1` and G13b sets `m2`; macOS ignores it. */
export type LinuxPortStage = 'dark' | 'm1' | 'm2';
export const LINUX_PORT_STAGE: LinuxPortStage = 'dark';

const STAGE_ORDER: readonly LinuxPortStage[] = ['dark', 'm1', 'm2'];

export type LinuxPortRefusal = 'linux-port-dark' | 'linux-m2-pending';

/** The host a command checks the stage against. */
export interface LinuxPortSite {
  platform: NodeJS.Platform;
  stage: LinuxPortStage;
}

type OpensAt = Exclude<LinuxPortStage, 'dark'>;

/** Why a command that opens at `opensAt` is refused at `site`, or null when it may run. */
export function linuxPortRefusal(site: LinuxPortSite, opensAt: OpensAt): LinuxPortRefusal | null {
  if (site.platform !== 'linux' || STAGE_ORDER.indexOf(site.stage) >= STAGE_ORDER.indexOf(opensAt)) return null;
  return site.stage === 'dark' ? 'linux-port-dark' : 'linux-m2-pending';
}

/**
 * The commands a Linux build runs only from a stage. A command's words match with every option token (`-…`) skipped,
 * so an option between or around them cannot carry a form past the gate that `app` would still resolve: some commands
 * drop `--json` wherever it sits before reading their subcommand. `staysOpen` gets the arguments after the last word and
 * names the forms that run at every stage.
 */
const LINUX_GATED: ReadonlyArray<{ words: readonly string[]; opensAt: OpensAt; staysOpen?: (args: readonly string[]) => boolean }> = [
  { words: ['auto'], opensAt: 'm1' },
  { words: ['lifecycle', 'init-greenfield'], opensAt: 'm1' },
  { words: ['migrate'], opensAt: 'm2' },
  { words: ['pi', 'migrate'], opensAt: 'm2' },
  { words: ['pi', 'rollback'], opensAt: 'm2' },
  { words: ['pi', 'repair'], opensAt: 'm2' },
  { words: ['pi', 'pool-inventory'], opensAt: 'm2', staysOpen: (args) => !args.includes('--record') },
  // The Pi token gate: Pi stays native until m2 (Q94). `gate --codex` is the legacy spelling of `qlb codex gate`, and
  // the Pi gate reads `--codex` anywhere as a usage error.
  { words: ['gate'], opensAt: 'm2', staysOpen: (args) => args.includes('--codex') },
  // Every Codex credential write, and every path to the one Codex refresh step (`consumeCodexSlot`).
  { words: ['codex', 'add'], opensAt: 'm2' },
  { words: ['codex', 'import-active'], opensAt: 'm2' },
  { words: ['codex', 'repair'], opensAt: 'm2' },
  { words: ['codex', 'refresh'], opensAt: 'm2' },
  { words: ['codex', 'verify-l13'], opensAt: 'm2', staysOpen: (args) => parseVerifyL13Args(args)?.action === 'status' },
  { words: ['codex', 'stage', 'start'], opensAt: 'm2' },
  { words: ['codex', 'stage', 'close'], opensAt: 'm2' },
  { words: ['codex', 'latch', 'clear'], opensAt: 'm2' },
  { words: ['switch', 'openai-codex'], opensAt: 'm2' },
  // Retiring Codex's native login renames its auth.json; `retire --native` is the legacy spelling.
  { words: ['retire', 'native', 'execute'], opensAt: 'm2', staysOpen: (args) => retireHarness(args) === 'claude-code' },
  { words: ['retire', 'execute'], opensAt: 'm2', staysOpen: (args) => retireHarness(args) === 'claude-code' },
  // Resync writes QLB's copy of a Pi-owned grant (Codex, xAI, Kimi, OpenRouter); only Claude's opens before m2.
  { words: ['native-resync'], opensAt: 'm2', staysOpen: (args) => legacyFlag(args, '--provider', ['--json']) === 'anthropic' },
];

/** The `--harness` that `parseRetireArgs` (`src/app.ts`) reads from the arguments after `execute`. */
function retireHarness(args: readonly string[]): string | undefined {
  return legacyFlag(args, '--harness', ['--json', '--confirm-real-retirement']);
}

/**
 * The value `src/app.ts`'s legacy parsers read for `flag`: they drop the first of each of `booleans`, then take `--db` and
 * its value, then read the word after the first `flag` (`takeFlag`).
 */
function legacyFlag(args: readonly string[], flag: string, booleans: readonly string[]): string | undefined {
  const rest = [...args];
  for (const name of booleans) {
    const index = rest.indexOf(name);
    if (index !== -1) rest.splice(index, 1);
  }
  const db = rest.indexOf('--db');
  if (db !== -1) rest.splice(db, 2);
  const index = rest.indexOf(flag);
  return index === -1 ? undefined : rest[index + 1];
}

/** Where test code (`test-support/linux-port-*.ts`) opens the stage; nothing in `src/` writes it. */
export const LINUX_PORT_TEST_STAGE = Symbol.for('qlb.linuxPortStage.test');

function isStage(value: unknown): value is LinuxPortStage {
  return typeof value === 'string' && (STAGE_ORDER as readonly string[]).includes(value);
}

/** This process's site: its platform, and the shipped stage unless a test preload set one. */
export function linuxPortSite(): LinuxPortSite {
  const injected = (globalThis as Record<symbol, unknown>)[LINUX_PORT_TEST_STAGE];
  return { platform: process.platform, stage: isStage(injected) ? injected : LINUX_PORT_STAGE };
}

/** The gated command `args` name and why `site` refuses it, or null when it may run. */
export function linuxPortGate(args: readonly string[], site: LinuxPortSite): { command: string; refusal: LinuxPortRefusal } | null {
  for (const gated of LINUX_GATED) {
    const after = argsAfterWords(args, gated.words);
    if (after === null || gated.staysOpen?.(after)) continue;
    const refusal = linuxPortRefusal(site, gated.opensAt);
    return refusal === null ? null : { command: gated.words.join(' '), refusal };
  }
  return null;
}

/** The arguments after `words` when they are the first of `args` that are not options, else null. */
function argsAfterWords(args: readonly string[], words: readonly string[]): readonly string[] | null {
  let matched = 0;
  for (const [index, arg] of args.entries()) {
    if (arg.startsWith('-')) continue;
    if (arg !== words[matched]) return null;
    matched += 1;
    if (matched === words.length) return args.slice(index + 1);
  }
  return null;
}
