import { join } from 'node:path';

import { openPinnedLinuxStore } from '../credential-backends';
import { CredentialPinRefused, readStoredPin } from '../credential-pin';
import type { LifecyclePhaseResult } from '../lifecycle-read';
import { check } from './_check';
import type { LinuxDoctorHost } from './_linux-host';
import type { HealthCheck } from './claude-slots';

export default check('linux:credential-pin');

const NAME = 'linux:credential-pin';

/**
 * The credential pin through the same check every Linux credential call runs (`openPinnedLinuxStore`), which only
 * reads. No pin before `init-greenfield` is the expected state of a new host; a greenfield row always has one.
 */
export function linuxCredentialPinCheck(dbPath: string, lifecycle: LifecyclePhaseResult, host: LinuxDoctorHost): HealthCheck {
  if (readStoredPin(dbPath).kind === 'absent') {
    if (lifecycle.available && lifecycle.greenfield) {
      return {
        name: NAME, level: 'FAIL', code: 'credential-backend-unpinned',
        message: `${dbPath} has a greenfield row but no credential pin; every credential operation refuses`,
      };
    }
    return {
      name: NAME, level: 'WARN', code: 'no-pin',
      message: 'no credential pin yet; credential operations refuse until qlb lifecycle init-greenfield pins this store',
    };
  }
  try {
    openPinnedLinuxStore({ dir: join(host.home, '.qlb'), dbPaths: [dbPath], root: host.root });
  } catch (error) {
    if (!(error instanceof CredentialPinRefused)) throw error;
    return { name: NAME, level: 'FAIL', code: error.code, message: error.message };
  }
  return { name: NAME, level: 'PASS', message: `the credential pin in ${dbPath} matches this host's machine id and credential key` };
}
