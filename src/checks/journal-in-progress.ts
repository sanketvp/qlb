import { join } from 'node:path';

import { claudePaths } from '../cc-paths';
import { claudeSwitchJournalPath, probeClaudeSwitchJournalOwner, readClaudeSwitchJournal, type ClaudeSwitchJournalOptions } from '../cc-switch-journal';
import { SqliteClaudeSlotRepository } from '../cc-slots';
import { classifyCswapImportJournals, probeCswapImportLock, type CswapImportJournalStatus } from '../cswap-import';
import { qlbHomeDir } from '../home';
import { platformKeychain } from '../keychain';
import { provenLiveness } from '../process-sighting';
import { openStoreConnection } from '../store';
import { check } from './_check';
import { isClaudeSwitchJournalCommitted } from './claude-switch-journal';
import { isLifecycleState, LIFECYCLE_STATES } from './lifecycle-phase';
import type { HealthCheck } from './claude-slots';

export default check('journal:in-progress');

const APPLICABLE_PHASES = new Set<string>(LIFECYCLE_STATES.filter((phase) => (
  phase === 'cutting-over' || phase === 'cutover' || phase === 'retired'
)));

export interface JournalDoctorOptions {
  journal?: ClaudeSwitchJournalOptions;
  journalDir?: string;
  now?: () => number;
}

export function unavailable(phase: string, name: string): HealthCheck | null {
  if (phase === 'unknown') return { name, level: 'WARN', message: 'lifecycle phase unavailable; journals cannot be evaluated' };
  if (!isLifecycleState(phase)) return { name, level: 'WARN', message: 'cannot evaluate: unknown lifecycle state' };
  if (!APPLICABLE_PHASES.has(phase)) return { name, level: 'N/A', message: `not applicable in phase=${phase}` };
  return null;
}

export function importOptions(dbPath: string, options: JournalDoctorOptions) {
  // The classifier never reads Keychain; this read-only repository prevents a
  // doctor invocation from creating a WAL file or otherwise advancing state.
  return {
    backupDir: '',
    journalDir: options.journalDir ?? join(qlbHomeDir(), '.qlb', 'backups'),
    keychain: platformKeychain,
    repository: new SqliteClaudeSlotRepository(openStoreConnection(dbPath, true)),
  };
}

function phases(journals: CswapImportJournalStatus[]): string {
  return journals.length === 0 ? 'none' : journals.map((journal) => `${journal.runId}:${journal.phase}`).join(', ');
}

/** Read-only visibility of active Claude-switch and C-swap import work. */
export async function journalInProgressCheck(dbPath: string, phase: string, options: JournalDoctorOptions = {}): Promise<HealthCheck> {
  const unavailableResult = unavailable(phase, 'journal:in-progress');
  if (unavailableResult) return unavailableResult;

  const journal: ClaudeSwitchJournalOptions = options.journal ?? (() => {
    const paths = claudePaths();
    return { configPath: paths.globalConfigPath, keychainService: paths.keychainService };
  })();
  // What to report of an open Claude switch journal: held while its owner lock is fresh or its owner provably runs, and a
  // warning while `ps` can show neither that its owner runs nor that it is gone.
  let switchLine: string | null = null;
  let ownerUnknown = false;
  try {
    const switchRead = readClaudeSwitchJournal(journal);
    if (switchRead.state === 'ok' && switchRead.journal.committed === undefined && switchRead.journal.closed === null
      && !isClaudeSwitchJournalCommitted(dbPath, switchRead.journal.attemptId)) {
      const path = claudeSwitchJournalPath(journal);
      const owner = probeClaudeSwitchJournalOwner(journal) === 'held' ? 'alive' : await provenLiveness(switchRead.journal.owner);
      ownerUnknown = owner === 'unknown';
      if (owner === 'alive') switchLine = `Claude switch journal ${path} is held`;
      if (ownerUnknown) {
        switchLine = `Claude switch journal ${path} may be in progress: QLB cannot tell whether process ${switchRead.journal.owner.pid}, which wrote it, still runs`;
      }
    }
  } catch {
    return { name: 'journal:in-progress', level: 'FAIL', message: 'Claude switch journal cannot be inspected' };
  }

  const imports = importOptions(dbPath, options);
  try {
    const held = probeCswapImportLock(imports).held;
    const journals = classifyCswapImportJournals(imports);
    if (switchLine === null && !held) return { name: 'journal:in-progress', level: 'PASS', message: 'no journal in progress' };
    const active: string[] = [];
    if (switchLine !== null) active.push(switchLine);
    if (held) active.push(`C-swap import lock is fresh; phases=${phases(journals)}`);
    return { name: 'journal:in-progress', level: ownerUnknown ? 'WARN' : 'INFO', message: active.join('; ') };
  } finally {
    imports.repository.close();
  }
}
