import { join } from 'node:path';

import type { LinuxPortRefusal } from '../linux-stage';
import { procfsIsProven } from '../process-sighting';
import { check } from './_check';
import { linuxM2Refusal, type LinuxDoctorHost } from './_linux-host';
import type { HealthCheck } from './claude-slots';

export default check('pi:rpc-guard');

const NAME = 'pi:rpc-guard';

/**
 * Whether the gate's Pi parent check (`readPiRpcParent`) can read a parent on this Linux host: from stage `m2` it reads
 * `/proc/<pid>` only once `procfsIsProven` shows that procfs numbers pids as the gate does.
 */
export function piRpcGuardCheck(host: LinuxDoctorHost): HealthCheck {
  const refusal = linuxM2Refusal(host);
  if (refusal !== null) {
    return { name: NAME, level: 'N/A', code: refusal, message: 'the gate reads no Pi parent on Linux before stage m2, so Pi gets no QLB credential here' };
  }
  const procRoot = join(host.root, 'proc');
  if (!procfsIsProven(procRoot)) {
    return {
      name: NAME, level: 'WARN', code: 'procfs-unproven',
      message: `${procRoot}/self/status does not show NSpid as this process's pid alone, so the gate reads no Pi parent and refuses every Pi credential request`,
    };
  }
  return { name: NAME, level: 'PASS', message: `${procRoot} numbers pids as the gate does, so it can read a Pi parent` };
}

/**
 * The Pi commands the stage gate (`LINUX_GATED`, `src/linux-stage.ts`) refuses on Linux below `m2`; every other Pi command
 * runs. A typed `qlb gate --codex` is one more `qlb gate` form; the legacy Codex gate is `qlb codex gate`, which is not gated.
 */
const PI_CLOSED_BEFORE_M2 = 'qlb gate in every form, qlb pi migrate, qlb pi rollback, qlb pi repair and qlb pi pool-inventory --record open on Linux; '
  + 'the legacy Codex gate, qlb codex gate, runs at every stage';

/** Below `m2` no Pi gets a QLB credential on Linux, so every other Pi row reports the stage refusal instead of its check. */
export function piStageRefusalRows(refusal: LinuxPortRefusal, checkNames: readonly string[]): HealthCheck[] {
  return checkNames
    .filter((name) => (name === 'pi' || name.startsWith('pi:')) && name !== NAME)
    .map((name) => ({ name, level: 'N/A', code: refusal, message: `not evaluated before stage m2, when ${PI_CLOSED_BEFORE_M2}` }));
}
