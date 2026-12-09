/**
 * Codex switch gate: `true` turns on manual switching (CX17); `false` is a dark build that refuses every switch.
 * It lives on its own so the consume path can stamp stop rows with it without
 * an import cycle; `codex-switch.ts` re-exports it.
 */
export const CODEX_SWITCH_COMMAND_ENABLED = true;
