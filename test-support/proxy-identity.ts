import { join } from 'node:path';

import type { LinuxPortSite } from '../src/linux-stage';
import { identitySource, sightProcess } from '../src/process-sighting';
import { processLstart } from '../src/proxy';

/** A site past the Linux port stage gate, for a proxy a test starts in its own process. */
export const OPEN_PORT_SITE: LinuxPortSite = { platform: process.platform, stage: 'm2' };

/** `NODE_OPTIONS` that open the stage in a QLB CLI a non-Node child (the Python wrapper) starts. */
export const OPEN_STAGE_NODE_OPTIONS = `--require "${join(__dirname, 'linux-port-open.js')}"`;

/** The identity this host's proxy and wrapper record for `pid`: `ps` lstart on macOS, the `proc:` record on Linux. */
export async function recordFor(pid: number): Promise<string> {
  if (identitySource() === 'ps') return processLstart(pid);
  const seen = await sightProcess(pid, { source: 'proc' });
  if (seen.state !== 'running') throw new Error(`pid ${pid} is not provably running: ${seen.state}`);
  return seen.lstart;
}
