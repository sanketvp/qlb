import type { TraceFinding, TraceState } from './trace-state';

export type StoreContentSurface = 'database' | 'backups' | 'credential-store' | 'stashes' | 'journals' | 'pi-owner';

export interface StoreContentPaths {
  dbPath: string;
  qlbDir: string;
  piOwnerPath: string;
}

export interface StoreContent {
  state: TraceState;
  findings: TraceFinding<StoreContentSurface>[];
}

export function storeContentPaths(_home: string, _dbPath?: string): StoreContentPaths {
  throw new Error('not implemented');
}

export function checkStoreContent(_paths: StoreContentPaths): StoreContent {
  throw new Error('not implemented');
}

export function storeContentRefusal(_content: StoreContent): 'store-not-empty' | 'store-state-unknown' | null {
  throw new Error('not implemented');
}
