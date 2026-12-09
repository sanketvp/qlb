import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import type { LaunchctlExec } from '../auto-agent-control';
import { autoAgentUnitPath } from '../auto-agent-systemd';
import { qlbHomeDir } from '../home';
import { linuxPortRefusal, linuxPortSite, type LinuxPortRefusal, type LinuxPortStage } from '../linux-stage';

/** What the Linux doctor rows read about this host; tests inject every field. */
export interface LinuxDoctorHost {
  /** Runs `systemctl --user` and `loginctl`; every call passes a timeout. */
  exec: LaunchctlExec;
  uid: number;
  /** The home this process resolves its paths from. */
  home: string;
  env: NodeJS.ProcessEnv;
  /** Where `/etc/machine-id` and the system binaries are read; `/` in production. */
  root: string;
  /** The node a new unit would name. */
  execPath: string;
  /** The Linux port stage; the Codex and Pi rows report its refusal below `m2`. */
  stage: LinuxPortStage;
}

/** The host the Linux rows read: none off Linux, and none in test mode unless a test injects one. */
export function linuxDoctorHost(platform: NodeJS.Platform, injected: LinuxDoctorHost | undefined): LinuxDoctorHost | undefined {
  if (platform !== 'linux') return undefined;
  if (injected !== undefined) return injected;
  if (process.env.QLB_TEST_MODE === '1') return undefined;
  return {
    exec: execFileSync, uid: process.getuid?.() ?? 0, home: qlbHomeDir(), env: process.env, root: '/', execPath: process.execPath,
    stage: linuxPortSite().stage,
  };
}

/** Why Codex and Pi are closed on this host, or null from stage `m2`. */
export function linuxM2Refusal(host: LinuxDoctorHost): LinuxPortRefusal | null {
  return linuxPortRefusal({ platform: 'linux', stage: host.stage }, 'm2');
}

export type InstalledUnit = { kind: 'absent' } | { kind: 'unreadable'; reason: string } | { kind: 'present'; text: string };

export function agentUnitPath(host: LinuxDoctorHost): string {
  return autoAgentUnitPath(host.env, host.home);
}

export function readInstalledUnit(host: LinuxDoctorHost): InstalledUnit {
  try {
    return { kind: 'present', text: readFileSync(agentUnitPath(host), 'utf8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable', reason: code ?? String(error) };
  }
}
