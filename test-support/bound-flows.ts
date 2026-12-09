/**
 * Every flow bound to the file store. CI (`scripts/check-flow-backend-log.cjs`) requires each one's verified line,
 * so this module imports nothing: the check runs outside test mode.
 */
export const BOUND_FLOWS = [
  'claude-switch-publish',
  'claude-consume-refresh',
  'claude-consume-cas-stash',
  'claude-stash-sweep',
  'claude-stash-adopt-reopened',
  'codex-switch-rotated-b',
  'codex-consume-stash-adopt',
  'single-consume-refresh',
  'single-consume-stash-adopt',
  'migration-commit',
] as const;

export type BoundFlow = typeof BOUND_FLOWS[number];
