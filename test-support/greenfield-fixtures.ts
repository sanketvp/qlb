import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { CswapRunResult } from '../src/cswap-evidence';
import type { GreenfieldDeps } from '../src/greenfield';

export const MACHINE_ID = '0123456789abcdef0123456789abcdef';
/** The home the claude-swap probes look under, inside the fake root. */
export const PROBE_HOME = '/home/u';

const USER_UNIT_PATH = '/home/u/.config/systemd/user /etc/systemd/user /usr/lib/systemd/user';
const SYSTEM_UNIT_PATH = '/etc/systemd/system /usr/lib/systemd/system';

const exited = (status: number, stdout: string, stderr = ''): CswapRunResult => ({ kind: 'exited', status, stdout, stderr });

/** What each command the claude-swap probes run answers on a host that never had claude-swap. */
export function cleanAnswers(): Map<string, CswapRunResult> {
  return new Map([
    ['systemctl --user show -p UnitPath --value', exited(0, `${USER_UNIT_PATH}\n`)],
    ['systemctl show -p UnitPath --value', exited(0, `${SYSTEM_UNIT_PATH}\n`)],
    ['systemctl --user show-environment', exited(0, 'HOME=/home/u\nLANG=C.UTF-8\nPATH=/usr/local/bin:/usr/bin:/bin\n')],
    ['crontab -l', exited(1, '', 'no crontab for u\n')],
    ['python3', exited(0, 'absent\n')],
  ]);
}

/**
 * A fake Linux host under `root`: `/etc/machine-id`, an empty probe home, and the probe commands' answers.
 * `onRun` sees every probe command before it is answered, so a test can change the host between passes.
 */
export class FakeHost {
  readonly answers = cleanAnswers();
  readonly calls: string[] = [];
  onRun: (key: string) => void = () => {};
  ps = (): string => '    1 /sbin/init\n  200 /usr/bin/bash\n';

  constructor(readonly root: string, machineId: string | null = MACHINE_ID) {
    mkdirSync(this.real(PROBE_HOME), { recursive: true });
    if (machineId !== null) this.write('/etc/machine-id', `${machineId}\n`);
  }

  real(path: string): string {
    return join(this.root, path);
  }

  write(path: string, content: string | Buffer): void {
    mkdirSync(dirname(this.real(path)), { recursive: true });
    writeFileSync(this.real(path), content);
  }

  deps(): GreenfieldDeps {
    return {
      root: this.root,
      commandPresence: () => 'absent',
      evidence: {
        home: PROBE_HOME,
        env: { HOME: PROBE_HOME, PATH: '/usr/local/bin:/usr/bin:/bin' },
        run: (file, args) => {
          const key = file === 'python3' ? file : [file, ...args].join(' ');
          this.calls.push(key);
          this.onRun(key);
          return this.answers.get(key) ?? { kind: 'failed', reason: `unexpected command ${key}` };
        },
        runPs: () => this.ps(),
      },
    };
  }
}
