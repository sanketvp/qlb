import type { PiProvider } from "./active-access.js";
import { QLB_RUNTIME_AUTH_SENTINEL } from "./providers/openai-codex.js";

export type QlbOwnedAuth = ReturnType<typeof qlbOwnedAuth>;

/**
 * Registration fields that keep Pi's own login for a QLB-owned provider out of use.
 *
 * Pi merges a name/config registration into its built-in provider, so omitting
 * `oauth` keeps Pi's handler: it would refresh, and rewrite, the auth.json entry
 * that holds QLB's placeholder. `apiKey` keeps a provider with no entry
 * configured, so the request reaches the gate instead of another provider.
 */
export function qlbOwnedAuth(provider: PiProvider) {
  return {
    apiKey: QLB_RUNTIME_AUTH_SENTINEL,
    oauth: {
      name: "QLB",
      isSubscription: true,
      async login(): Promise<never> {
        throw new Error(
          `QLB owns ${provider} in Pi. To log in natively, start pi --no-extensions, or restart Pi if QLB no longer owns it.`,
        );
      },
      // Pi stores what this returns. Throwing would hide the gate's cause behind
      // "OAuth refresh failed"; the stored entry is the gate's to judge.
      async refreshToken<Credential>(credential: Credential): Promise<Credential> {
        return credential;
      },
      getApiKey: () => QLB_RUNTIME_AUTH_SENTINEL,
    },
  };
}
