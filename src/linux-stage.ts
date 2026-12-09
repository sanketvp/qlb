import type { CommandContext } from './registry';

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

/**
 * The site of this process. A test process with its own home (the `qlbHomeDir` rule) reaches no live state,
 * so it runs every path at the last stage; a test of the guard itself injects its site.
 */
export function processLinuxPortSite(env: NodeJS.ProcessEnv): LinuxPortSite {
  const testHome = env.QLB_TEST_MODE === '1' && typeof env.QLB_HOME === 'string' && env.QLB_HOME.length > 0;
  return { platform: process.platform, stage: testHome ? 'm2' : LINUX_PORT_STAGE };
}

/** Why a command that opens at `opensAt` is refused at `site`, or null when it may run. */
export function linuxPortRefusal(site: LinuxPortSite, opensAt: Exclude<LinuxPortStage, 'dark'>): LinuxPortRefusal | null {
  if (site.platform !== 'linux' || STAGE_ORDER.indexOf(site.stage) >= STAGE_ORDER.indexOf(opensAt)) return null;
  return site.stage === 'dark' ? 'linux-port-dark' : 'linux-m2-pending';
}

type OpensAt = Exclude<LinuxPortStage, 'dark'>;

/** The commands a Linux build runs only from a stage, by their leading words after the config flags. */
const LINUX_GATED: ReadonlyArray<{ words: readonly string[]; opensAt: OpensAt }> = [
  { words: ['auto'], opensAt: 'm1' },
  { words: ['lifecycle', 'init-greenfield'], opensAt: 'm1' },
  { words: ['migrate'], opensAt: 'm2' },
  { words: ['pi', 'migrate'], opensAt: 'm2' },
  { words: ['pi', 'rollback'], opensAt: 'm2' },
  { words: ['pi', 'repair'], opensAt: 'm2' },
];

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

/** The gated command `words` start with and why `site` refuses it, or null when it may run. */
export function linuxPortGate(words: readonly string[], site: LinuxPortSite): { command: string; refusal: LinuxPortRefusal } | null {
  const gated = LINUX_GATED.find((entry) => entry.words.every((word, i) => words[i] === word));
  const refusal = gated === undefined ? null : linuxPortRefusal(site, gated.opensAt);
  return refusal === null ? null : { command: gated!.words.join(' '), refusal };
}

/** Prints the refusal and returns exit 3 until the Linux port reaches `opensAt`; run it before any store open or credential read. */
export function refuseUntilLinuxStage(ctx: CommandContext, command: string, opensAt: Exclude<LinuxPortStage, 'dark'>): 3 | null {
  const refusal = linuxPortRefusal(ctx.linuxPortSite ?? processLinuxPortSite(ctx.env), opensAt);
  if (refusal === null) return null;
  ctx.stderr(`qlb ${command}: refused: ${refusal}`);
  return 3;
}
