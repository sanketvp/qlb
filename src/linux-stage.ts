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
  if (gated === undefined) return null;
  const refusal = linuxPortRefusal(site, gated.opensAt);
  return refusal === null ? null : { command: gated.words.join(' '), refusal };
}
