/** One `qlb codex verify-l13` action. */
export type VerifyL13Args =
  | { action: 'status'; json: boolean }
  | { action: 'launch' }
  | { action: 'begin'; restart: boolean }
  | { action: 'mark-message' }
  | { action: 'watch' }
  | { action: 'complete'; preSwitch: boolean };

/** The action `args` name, or null for a usage error. The Linux stage gate reads it before `app` loads, so this module imports nothing. */
export function parseVerifyL13Args(args: readonly string[]): VerifyL13Args | null {
  const [action, ...rest] = args;
  const only = (...allowed: string[]): boolean => rest.length <= allowed.length && rest.every((arg, index) => arg === allowed[index]);
  switch (action) {
    case '--status':
      return only('--json') ? { action: 'status', json: rest.length === 1 } : null;
    case '--launch':
      return rest.length === 0 ? { action: 'launch' } : null;
    case '--begin':
      return only('--restart') ? { action: 'begin', restart: rest.length === 1 } : null;
    case '--mark-message':
      return rest.length === 0 ? { action: 'mark-message' } : null;
    case '--watch':
      return rest.length === 0 ? { action: 'watch' } : null;
    case '--complete':
      return only('--pre-switch') ? { action: 'complete', preSwitch: rest.length === 1 } : null;
    default:
      return null;
  }
}
