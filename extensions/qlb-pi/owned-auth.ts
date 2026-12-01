import type { PiProvider } from "./active-access.js";
import { QLB_RUNTIME_AUTH_SENTINEL } from "./providers/openai-codex.js";

export type QlbOwnedAuth = ReturnType<typeof qlbOwnedAuth>;

/**
 * Pi merges a name/config registration into its built-in provider, so omitting
 * `oauth` keeps Pi's handler. `apiKey` keeps a provider with no entry
 * configured, so the request reaches the gate instead of another provider.
 */
export function qlbOwnedAuth(provider: PiProvider) {
  return {
    apiKey: QLB_RUNTIME_AUTH_SENTINEL,
    oauth: {
      name: "QLB",
      async login(): Promise<never> {
        throw new Error(
          `QLB owns ${provider} in Pi. To log in natively, start pi --no-extensions, or restart Pi if QLB no longer owns it.`,
        );
      },
      // Pi rewrites auth.json with whatever this returns.
      async refreshToken(): Promise<never> {
        throw new Error(`QLB owns ${provider} in Pi and never refreshes its auth.json entry. Run qlb doctor.`);
      },
      getApiKey: () => QLB_RUNTIME_AUTH_SENTINEL,
    },
  };
}

/** With `authHeader` in models.json, Pi puts its own key in an Authorization header. */
export function withoutAuthorization<Value>(headers: Record<string, Value> | undefined): Record<string, Value> | undefined {
  return headers && Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization"));
}
