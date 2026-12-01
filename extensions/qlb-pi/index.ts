// qlb-pi — Pi extension that obtains owned-provider access through QLB gates (§4.7.2).
//
// Request-shaping is intentionally duplicated from anthropic-pool
// (request-shaping.ts / system-prompt-shaping.ts / constants.ts). A live
// 2026-09-08 verification showed that sending an OAuth token without that
// shaping is rejected as a third-party app (HTTP 400: "Third-party apps now
// draw from your extra usage"). This copy is kept because Pi's jiti loader
// loads each extension from its own directory; qlb-pi must not depend on
// anthropic-pool remaining installed.
//
// Verified live 2026-09-08 against a real Pi runtime: real Anthropic
// requests were sent through this extension's streamSimple/onPayload path
// and succeeded (HTTP 200, correct completions), and the audit log recorded
// accurate outcomes for those requests, after two bug fixes (request-shaping
// and audit-log accuracy — see repo history for details).
//
// The extension remains INERT by default. Standard activation is gated on
// ~/.pi/agent/qlb-owner.json, created only by QLB's own
// `qlb migrate ... --confirm-real-cutover` flow. QLB_PI_REHEARSAL=1 only
// registers the Anthropic source; its gate still rejects requests without an
// owner entry. Installing via `pi install` (which just registers the extension
// file per package.json's "pi" manifest) does NOT by itself activate anything,
// touch credentials, or affect anthropic-pool's registration — a separate,
// explicit migration step is required first.
//
// When active:
//   - unregisters the built-in anthropic provider (same hook anthropic-pool
//     uses at index.ts:55-60) and re-registers with a streamSimple that calls
//     `qlb gate anthropic --json` per request. The gate selects and reads the
//     credential; this extension never resolves an account or reads Keychain;
//     it applies anthropic-pool's OAuth payload shaping via onPayload;
//   - records each decision's outcome for audit (jsonl) from the real stream
//     events / HTTP status — never assumed "ok";
//   - adds `/qlb` (status / migrate status).
//
// QLB_PI_REHEARSAL=1  → force Anthropic source registration for forward rehearsal (S3); the gate still requires an owner entry and fails closed without one.
// QLB_PI_REHEARSAL=0  → force-inert (rollback verification, R3), even with an owner file.
// unset               → owner file decides.
//
// Consume mode (cswap): with no owner file and `qlb consume status` = CONSUMED,
// Anthropic requests use cswap's currently-active Claude Code login (read-only
// Keychain GET, never refreshed or written) as `cswap-active`. A missing or
// stale quota reading is unknown and the request proceeds. A fresh provider
// reading that shows that login exhausted refuses before the Keychain read.
// Owner file (or rehearsal) + CONSUMED/unknown journal, or a malformed owner
// file, is a conflict: Anthropic is replaced by a stub that only returns an error.
// See decidePiMode in consume.ts.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Api, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { validatePiOwnerDocument } from "../../src/pi-owner-document.js";
import { ownedSmokeResync, streamWithAuthRetry } from "./auth-retry.js";
import { qlbUnavailable, type PiProvider } from "./active-access.js";
import { qlbOwnedAuth, withoutAuthorization } from "./owned-auth.js";
import { createAnthropicSource } from "./providers/anthropic.js";
import {
  composeOpenRouterModels,
  OpenRouterModelsJsonBlockedError,
  openRouterSourceMode,
  readOpenRouterModelsJson,
  registerOpenRouterSource,
  registerOpenRouterUnavailableSource,
  type OpenRouterSourceDeps,
  type ProviderApi as OpenRouterProviderApi,
} from "./providers/openrouter.js";
import {
  registerXaiProvider,
  type XaiBuiltin,
  type XaiEventSink,
  type XaiProviderApi,
} from "./providers/xai.js";
import {
  QLB_RUNTIME_AUTH_SENTINEL,
  registerOpenAICodexProvider,
  type OpenAICodexBuiltin,
  type OpenAICodexEventSink,
  type OpenAICodexModel,
  type OpenAICodexProviderApi,
} from "./providers/openai-codex.js";
import {
  accountFg,
  buildExpandPanelLines,
  buildFooterLines,
  EXPAND_SHORTCUT,
  parseDoctorJson,
  readAccountFooterData,
  readCheapHealth,
  readExpandPanelData,
  type ExpandPanelData,
  type HealthFooterData,
} from "./footer.js";
import { classifyHttpStatus } from "./outcome.js";
import { shapeAnthropicOAuthPayload } from "./request-shaping.js";
import {
  canSkipJournal,
  conflictMessage,
  consumeMarkerPath,
  qlbDbPath,
  decidePiMode,
  ownerStateForProvider,
  parseConsumeStatus,
  readActiveClaudeAccess,
  readConsumeQuotaReadings,
  readOwnerFileState,
  readPiOwnerFile,
  type ConsumeJournal,
} from "./consume.js";
import { registerKimiCodingProvider } from "./providers/kimi-coding.js";
import {
  registerConflictProvider,
  registerConsumeProvider,
  type Builtin,
  type ProviderApi,
} from "./consume-provider.js";

const OWNER_FILE = join(homedir(), ".pi", "agent", "qlb-owner.json");
const AUDIT_DIR = join(homedir(), ".qlb");
const AUDIT_FILE = join(AUDIT_DIR, "outcomes.jsonl");
// Covers 9s + 9s credential locks and a 10s refresh POST, with margin.
const ANTHROPIC_GATE_TIMEOUT_MS = 45_000;
// Doctor scans the login Keychain, so concurrent Pi footers must refresh sparingly.
const DOCTOR_REFRESH_MS = 15 * 60_000;

function accessFingerprint(token: string): string {
  return `sha256-at:${createHash("sha256").update(token, "utf8").digest("hex")}`;
}

/**
 * Codex ownership is explicit: the shared v2 document must name Codex, while
 * the shadow-retaining migration artifact is itself Codex-specific. A legacy
 * shared v1 document remains Anthropic-only (see ownerStateForProvider()).
 */
function qlbOwnsProvider(provider: "openai-codex"): boolean {
  try {
    const owner = validatePiOwnerDocument(JSON.parse(readFileSync(OWNER_FILE, "utf8")) as unknown);
    if ("providers" in owner && (owner.providers as Record<string, unknown>)[provider]) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[qlb-pi] refusing native openai-codex fallback: malformed shared owner file ${OWNER_FILE}`);
      return true;
    }
  }

  const providerOwnerFile = join(dirname(OWNER_FILE), `qlb-owner-${provider}.json`);
  if (!existsSync(providerOwnerFile)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(providerOwnerFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
    const owner = parsed as Record<string, unknown>;
    // A malformed provider-specific artifact must still replace native OAuth.
    if (typeof owner.owner !== "string" || !Array.isArray(owner.accounts)) return true;
    return owner.owner === "qlb" && owner.accounts.some((account) => !!account && typeof account === "object"
      && !Array.isArray(account) && (account as Record<string, unknown>).provider === provider);
  } catch {
    return true;
  }
}

function findQlbCli(): { cmd: string; prefix: string[] } {
  if (process.env.QLB_CLI) {
    return { cmd: process.execPath, prefix: [process.env.QLB_CLI] };
  }
  const repoCli = join(__dirname, "..", "..", "dist", "cli.js");
  if (existsSync(repoCli)) {
    return { cmd: process.execPath, prefix: [repoCli] };
  }
  return { cmd: "qlb", prefix: [] };
}

function runQlb(
  args: string[],
  timeoutMs = 15_000,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const { cmd, prefix } = findQlbCli();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...prefix, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`qlb ${args.join(" ")} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? 1 });
    });
  });
}

interface ResolveOk {
  decisionId?: number;
  provider?: string;
  accountId?: string;
  model?: string;
  reason?: string;
  mode?: string;
}

interface ConsumeJournalResult {
  state: ConsumeJournal;
  cause?: "missing-binary";
}

async function qlbConsumeJournal(timeoutMs = 10_000): Promise<ConsumeJournalResult> {
  try {
    const result = await runQlb(
      ["consume", "status", "--provider", "anthropic", "--json"],
      timeoutMs,
    );
    return { state: parseConsumeStatus(result.code, result.stdout) };
  } catch (error) {
    return {
      state: "unknown",
      ...(error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT"
        ? { cause: "missing-binary" as const }
        : {}),
    };
  }
}

function recordOutcome(entry: Record<string, unknown>): void {
  try {
    if (!existsSync(AUDIT_DIR)) mkdirSync(AUDIT_DIR, { recursive: true, mode: 0o700 });
    appendFileSync(AUDIT_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch (err) {
    console.error("[qlb-pi] failed to record outcome:", err);
  }
}

async function resolveOpenRouterSourceDeps(): Promise<OpenRouterSourceDeps> {
  // The extension loader resolves this import through Pi's Jiti aliases. Do
  // not use module.require(): pi-ai exposes ./compat to ESM imports only.
  const namespace = (await import("@earendil-works/pi-ai/compat")) as unknown as {
    getModels?: (provider: string) => Array<{ id: string; api?: unknown; provider?: unknown }>;
    openAICompletionsApi?: () => { streamSimple?: OpenRouterSourceDeps["transport"] };
    anthropicMessagesApi?: () => { streamSimple?: OpenRouterSourceDeps["transport"] };
  };
  const builtinModels = namespace.getModels?.("openrouter");
  const openai = namespace.openAICompletionsApi?.().streamSimple;
  const anthropic = namespace.anthropicMessagesApi?.().streamSimple;
  if (!builtinModels || typeof openai !== "function" || typeof anthropic !== "function") {
    throw new Error("qlb-pi: Pi compat has no OpenRouter model catalog or transport");
  }
  // ExtensionAPI exposes no ModelRuntime/composed catalog. Mirror Pi's models.json
  // JSONC parsing and composition here so registering models does not discard an
  // operator's OpenRouter additions, metadata, or provider baseUrl.
  // Pi exports getAgentDir(), which is also the resolver used by its regular
  // runtime (PI_CODING_AGENT_DIR first, then ~/.pi/agent). Its ExtensionAPI
  // deliberately has no SDK agentDir field, so the extension uses that same
  // public resolver rather than rebuilding a home-directory path.
  const config = readOpenRouterModelsJson(join(getAgentDir(), "models.json"));
  const models = composeOpenRouterModels(builtinModels, config);
  const anthropicModelIds = new Set(models.filter((model) => model.api === "anthropic-messages").map((model) => model.id));
  return {
    models,
    ...(config ? { modelsJson: config } : {}),
    ...(config?.baseUrl ? { baseUrl: config.baseUrl } : {}),
    createStream: () => createAssistantMessageEventStream() as never,
    transport: (model, context, options) => {
      const api = anthropicModelIds.has(model.id) ? "anthropic-messages" : "openai-completions";
      return (api === "anthropic-messages" ? anthropic : openai)({ ...model, api }, context, options);
    },
  };
}

type StreamSimple = (
  model: Model<Api>,
  context: Context,
  // Pi 1.4.0's SimpleStreamOptions has no disableContinuation; 1.6 does.
  options?: SimpleStreamOptions & { disableContinuation?: boolean },
) => AsyncIterable<unknown>;

interface BuiltinAnthropicCatalog {
  models: readonly Model<Api>[];
  baseUrl?: string;
}

async function resolveBuiltinAnthropicCatalog(): Promise<BuiltinAnthropicCatalog> {
  // Pi exposes only root, /compat, /models, /oauth, and /providers/all to
  // extensions. Do not import a provider-specific subpath: bundled Pi cannot
  // resolve it.
  const providers = (await import("@earendil-works/pi-ai/providers/all")) as unknown as {
    builtinProviders?: () => Array<{ id?: unknown; baseUrl?: string; getModels?: () => readonly Model<Api>[] }>;
  };
  const catalog = providers.builtinProviders?.().find((candidate) => candidate.id === "anthropic");
  if (!catalog?.getModels) throw new Error("qlb-pi: Pi has no Anthropic provider catalog");
  return { models: catalog.getModels(), ...(catalog.baseUrl ? { baseUrl: catalog.baseUrl } : {}) };
}

const ANTHROPIC_RUNTIME_SENTINEL_MARKER = Symbol.for("qlb-pi.anthropicRuntimeSentinel");

type RuntimeApiKeyCall = () => void | Promise<void>;

/** RuntimeCredentials returns void; ModelRuntime returns a Promise. */
function callRuntimeApiKey(fn: RuntimeApiKeyCall | undefined): boolean {
  try {
    if (!fn) return false;
    const result = fn();
    if (result && typeof result.then === "function") result.then(undefined, () => undefined);
    return true;
  } catch {
    return false;
  }
}

function setRuntimeAnthropicSentinel(ctx: unknown): void {
  // RuntimeCredentials has no value reader (only hasRuntimeApiKey), so retain
  // process ownership across jiti reloads instead of inspecting its private map.
  const runtime = (ctx as { modelRegistry?: { runtime?: { setRuntimeApiKey?: (provider: string, key: string) => void | Promise<void> } } }).modelRegistry?.runtime;
  const setRuntimeApiKey = runtime?.setRuntimeApiKey;
  if (callRuntimeApiKey(setRuntimeApiKey
    ? () => setRuntimeApiKey.call(runtime, "anthropic", QLB_RUNTIME_AUTH_SENTINEL)
    : undefined)) {
    (globalThis as Record<PropertyKey, unknown>)[ANTHROPIC_RUNTIME_SENTINEL_MARKER] = true;
  }
}

function removeRuntimeAnthropicSentinel(ctx: unknown): void {
  const marker = globalThis as Record<PropertyKey, unknown>;
  if (marker[ANTHROPIC_RUNTIME_SENTINEL_MARKER] !== true) return;
  const runtime = (ctx as { modelRegistry?: { runtime?: { removeRuntimeApiKey?: (provider: string) => void | Promise<void> } } }).modelRegistry?.runtime;
  const removeRuntimeApiKey = runtime?.removeRuntimeApiKey;
  callRuntimeApiKey(removeRuntimeApiKey ? () => removeRuntimeApiKey.call(runtime, "anthropic") : undefined);
  delete marker[ANTHROPIC_RUNTIME_SENTINEL_MARKER];
}

interface BuiltinAnthropicStreams {
  stream: Builtin;
  streamSimple: Builtin;
}

async function resolveBuiltinAnthropicStreams(): Promise<BuiltinAnthropicStreams> {
  const namespace = (await import("@earendil-works/pi-ai/compat")) as unknown as {
    anthropicMessagesApi?: () => { stream?: Builtin; streamSimple?: Builtin };
  };
  const api = namespace.anthropicMessagesApi?.();
  if (typeof api?.stream !== "function" || typeof api.streamSimple !== "function") {
    throw new Error(
      "qlb-pi: @earendil-works/pi-ai/compat exported no anthropicMessagesApi stream/streamSimple",
    );
  }
  return { stream: api.stream, streamSimple: api.streamSimple };
}

async function resolveBuiltinAnthropicStreamSimple(): Promise<StreamSimple> {
  // `as unknown as`: Pi's compat types evolve (0.87 narrowed Context → TranscriptContext); we
  // only rely on the runtime shape, which is verified right below and by `qlb doctor` (pi:typecheck).
  const namespace = (await import("@earendil-works/pi-ai/compat")) as unknown as {
    anthropicMessagesApi?: () => { streamSimple?: StreamSimple };
  };
  const streamSimple = namespace.anthropicMessagesApi?.()?.streamSimple;
  if (typeof streamSimple !== "function") {
    throw new Error(
      "qlb-pi: @earendil-works/pi-ai/compat exported no anthropicMessagesApi().streamSimple",
    );
  }
  return streamSimple;
}

/**
 * Pi's RuntimeCredentials answers with this non-secret key before it reads
 * auth.json, so Pi never refreshes an expired entry.
 */
function holdRuntimeSentinel(pi: ExtensionAPI, provider: PiProvider): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.modelRegistry.getProviderAuthStatus(provider).source === "runtime") return;
    const { runtime } = ctx.modelRegistry as unknown as { runtime?: { setRuntimeApiKey?: (provider: string, key: string) => void | Promise<void> } };
    callRuntimeApiKey(() => runtime?.setRuntimeApiKey?.(provider, QLB_RUNTIME_AUTH_SENTINEL));
  });
}

/**
 * Pi sends a models.json model whose API differs from the registered one to its
 * global API table, with the provider's key.
 */
async function refuseUnservedApis(pi: ExtensionAPI, owned: ReadonlySet<string>): Promise<void> {
  const { getApiProviders } = await import("@earendil-works/pi-ai/compat");
  const guarded = new WeakSet<object>();
  const refuseOwned = (model: Model<Api>) => {
    if (owned.has(model.provider)) {
      throw new Error(`QLB owns ${model.provider} in Pi and does not serve its ${model.api} models`);
    }
  };
  const guard = () => {
    for (const entry of getApiProviders()) {
      if (guarded.has(entry)) continue;
      guarded.add(entry);
      const { stream, streamSimple } = entry;
      // In place: Pi compares its built-in entries by identity, and a new
      // registration would lose the owning extension's source id.
      entry.stream = (model, context, options) => {
        refuseOwned(model);
        return stream(model, context, options);
      };
      entry.streamSimple = (model, context, options) => {
        refuseOwned(model);
        return streamSimple(model, context, options);
      };
    }
  };
  guard();
  // Extensions loaded after this one can add APIs, and another session's reload
  // in this process replaces the entries.
  pi.on("session_start", guard);
  pi.on("turn_start", guard);
}

/** Install xAI only after its owner entry exists; a compat failure still replaces native auth. */
async function registerOwnedXaiProvider(pi: ExtensionAPI): Promise<void> {
  const deps = { createStream: () => createAssistantMessageEventStream() as unknown as XaiEventSink };
  try {
    const namespace = (await import("@earendil-works/pi-ai/compat")) as unknown as {
      openAIResponsesApi?: () => { streamSimple?: XaiBuiltin };
    };
    const builtin = namespace.openAIResponsesApi?.()?.streamSimple;
    if (typeof builtin !== "function") throw new Error("missing openAIResponsesApi streamSimple");
    registerXaiProvider(pi as unknown as XaiProviderApi, builtin, deps);
  } catch (err) {
    // Never leave Pi's native xAI provider active when QLB owns it.
    console.error("[qlb-pi] could not resolve builtin xAI transport:", err);
    const unavailableTransport: XaiBuiltin = () => { throw new Error("xai transport unavailable"); };
    registerXaiProvider(pi as unknown as XaiProviderApi, unavailableTransport, {
      ...deps,
      gate: async () => { throw new Error("xai gate unavailable"); },
    });
  }
}

/** Install Codex only after its v2 owner entry exists; compat failures stay fail-closed. */
async function registerOwnedOpenAICodexProvider(pi: ExtensionAPI): Promise<void> {
  const deps = { createStream: () => createAssistantMessageEventStream() as unknown as OpenAICodexEventSink };
  try {
    const namespace = (await import("@earendil-works/pi-ai/compat")) as unknown as {
      openAICodexResponsesApi?: () => { streamSimple?: OpenAICodexBuiltin };
    };
    // Pi exposes only root, /compat, /models, /oauth, and /providers/all to
    // extensions (Pi 1.4.0 dist/core/extensions/loader.js:63-81;
    // dist/core/extensions/virtual-modules.js:14-38). Do not import a
    // provider-specific subpath: bundled Pi cannot resolve it.
    const providers = (await import("@earendil-works/pi-ai/providers/all")) as unknown as {
      builtinProviders?: () => Array<{ id?: unknown; baseUrl?: string; getModels?: () => readonly OpenAICodexModel[] }>;
    };
    const builtin = namespace.openAICodexResponsesApi?.()?.streamSimple;
    const catalog = providers.builtinProviders?.().find((candidate) => candidate.id === "openai-codex");
    if (typeof builtin !== "function" || !catalog?.getModels) throw new Error("missing OpenAI Codex Pi transport/catalog");
    registerOpenAICodexProvider(pi as unknown as OpenAICodexProviderApi, builtin, {
      ...deps, models: catalog.getModels(), baseUrl: catalog.baseUrl,
    });
  } catch (err) {
    // Never leave Pi's native Codex provider active when QLB owns it.
    console.error("[qlb-pi] could not resolve builtin OpenAI Codex transport:", err);
    const unavailableTransport: OpenAICodexBuiltin = () => { throw new Error("openai-codex transport unavailable"); };
    registerOpenAICodexProvider(pi as unknown as OpenAICodexProviderApi, unavailableTransport, {
      ...deps,
      runGate: async () => { throw new Error("openai-codex gate unavailable"); },
    });
  }
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const owned = new Set<PiProvider>();
  const kimiCodingOwner = registerKimiCodingProvider(pi as unknown as Parameters<typeof registerKimiCodingProvider>[0], {
    createStream: () => createAssistantMessageEventStream() as unknown as { push(event: unknown): void; end(): void },
  });
  if (kimiCodingOwner) owned.add("kimi-coding");
  // Each v2 provider decides ownership independently; OpenRouter must be
  // registered even when Anthropic remains inert. A missing Pi compat surface
  // replaces its catalog with a fail-closed source rather than native auth.
  if (openRouterSourceMode() !== "inert") {
    const openRouterProviderApi = pi as unknown as OpenRouterProviderApi;
    try {
      await registerOpenRouterSource(openRouterProviderApi, await resolveOpenRouterSourceDeps());
    } catch (error) {
      if (error instanceof OpenRouterModelsJsonBlockedError) {
        // Pi 1.4.0 exposes no request hook with a provider/model identity:
        // before_provider_request only carries payload (types.d.ts:692-696),
        // and before_provider_headers only carries headers (698-703). Do not
        // pretend that either can intercept the native OpenRouter request.
        console.error('[qlb-pi] models.json openrouter block prevents QLB from managing OpenRouter — fix or remove it');
      } else {
        await registerOpenRouterUnavailableSource(openRouterProviderApi, () => createAssistantMessageEventStream() as never);
      }
    }
  }

  // ExtensionAPI exposes ModelRegistry only in lifecycle contexts. Register
  // cleanup before evaluating the mode so a reload into inert cannot retain a
  // sentinel the prior active extension installed.
  pi.on("session_start", (_event, ctx) => {
    removeRuntimeAnthropicSentinel(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    removeRuntimeAnthropicSentinel(ctx);
  });

  const rehearsal = process.env.QLB_PI_REHEARSAL;
  const base =
    rehearsal === "0"
      ? null
      : {
          rehearsal,
          owner: readOwnerFileState(OWNER_FILE),
          // Written by `qlb consume enable`, removed by `disable`: a CLI-independent signal.
          marker: existsSync(consumeMarkerPath()),
        };
  // Pi users who never used QLB (no database) are decided without spawning the CLI.
  const journal =
    base && !canSkipJournal({ ...base, dbExists: existsSync(qlbDbPath()) })
      ? await qlbConsumeJournal()
      : null;
  const modeInput = journal ? { ...base!, journal: journal.state } : null;
  const mode = modeInput ? decidePiMode(modeInput) : "inert";
  const xaiOwner = base && (() => {
    const owner = readPiOwnerFile(OWNER_FILE);
    return decidePiMode("xai", {
      rehearsal,
      owner: ownerStateForProvider(owner, "xai"),
    }) !== "inert";
  })();
  if (xaiOwner) {
    owned.add("xai");
    await registerOwnedXaiProvider(pi);
  }
  const openAICodexOwner = base && qlbOwnsProvider("openai-codex");
  if (openAICodexOwner) {
    owned.add("openai-codex");
    await registerOwnedOpenAICodexProvider(pi);
  }
  const rehearsalOnly = modeInput?.owner === "absent";
  if ((mode === "owned" || mode === "conflict") && !rehearsalOnly) owned.add("anthropic");
  if (owned.size > 0) {
    for (const provider of owned) holdRuntimeSentinel(pi, provider);
    try {
      await refuseUnservedApis(pi, owned);
    } catch (err) {
      // Throwing here would unload QLB and leave every owned provider native.
      console.error("[qlb-pi] could not refuse Pi's other APIs for owned providers:", err);
    }
  }
  if (mode === "inert") {
    // Inert for Anthropic: QLB does not own it and consume is off. Its pool remains registered.
    return;
  }
  const providerApi = pi as unknown as ProviderApi;
  if (mode === "conflict") {
    // Fail closed before any credential read: no other provider may serve Anthropic.
    // Retain only the built-in catalog; failure to load it still registers a
    // complete QLB-auth provider rather than merging native OAuth.
    let catalog: BuiltinAnthropicCatalog | undefined;
    try {
      catalog = await resolveBuiltinAnthropicCatalog();
    } catch (err) {
      console.error("[qlb-pi] could not resolve builtin anthropic catalog:", err);
    }
    registerConflictProvider(
      providerApi,
      () => createAssistantMessageEventStream() as never,
      // A malformed owner file is the conflict's own cause, so its text outranks missing-binary.
      journal?.cause === "missing-binary" && modeInput!.owner !== "malformed"
        ? qlbUnavailable("anthropic", "missing-binary").error.errorMessage
        : conflictMessage(modeInput!),
      catalog,
    );
    pi.on("session_start", (_event, ctx) => {
      setRuntimeAnthropicSentinel(ctx);
      ctx.ui.setStatus("qlb", "qlb-pi CONFLICT");
    });
    return;
  }

  let lastDecision: ResolveOk | null = null;
  let footerModelId: string | undefined;
  let footerExpanded = false;
  let requestFooterRender: (() => void) | null = null;
  let builtin: StreamSimple;
  let catalog: BuiltinAnthropicCatalog | undefined;

  const toggleFooterExpand = () => {
    try {
      footerExpanded = !footerExpanded;
      requestFooterRender?.();
    } catch {
      // fail-open: leave the compact footer as-is
    }
  };
  pi.on("model_select", (event) => {
    footerModelId = event.model.id;
  });
  if (mode === "consume") {
    let streams: BuiltinAnthropicStreams;
    try {
      streams = await resolveBuiltinAnthropicStreams();
      catalog = await resolveBuiltinAnthropicCatalog();
    } catch (err) {
      console.error("[qlb-pi] could not resolve builtin anthropic transport/catalog:", err);
      // Do not fall back to anthropic-pool (it refreshes its own copies).
      registerConflictProvider(
        providerApi,
        () => createAssistantMessageEventStream() as never,
        "qlb-pi could not load Pi's Anthropic transport/catalog; cswap consume is unavailable",
      );
      pi.on("session_start", (_event, ctx) => {
        setRuntimeAnthropicSentinel(ctx);
      });
      return;
    }
    registerConsumeProvider(providerApi, streams.streamSimple, {
      createStream: () => createAssistantMessageEventStream() as never,
      models: catalog?.models,
      baseUrl: catalog?.baseUrl,
      consumeJournal: async () => (await qlbConsumeJournal(5_000)).state,
      ownerState: () => readOwnerFileState(OWNER_FILE),
      readAccess: () => readActiveClaudeAccess(),
      readQuota: () => readConsumeQuotaReadings(qlbDbPath()),
      shapePayload: shapeAnthropicOAuthPayload,
      recordOutcome,
      onDecision: (decision) => {
        lastDecision = decision;
      },
    }, streams.stream);
    pi.on("session_start", (_event, ctx) => {
      setRuntimeAnthropicSentinel(ctx);
    });
  } else {
    const ownedAuth = rehearsalOnly ? {} : qlbOwnedAuth("anthropic");
    try {
      builtin = await resolveBuiltinAnthropicStreamSimple();
    } catch (err) {
      console.error("[qlb-pi] could not resolve builtin anthropic transport:", err);
      if (rehearsalOnly) return;
      pi.unregisterProvider("anthropic");
      pi.registerProvider("anthropic", {
        api: "anthropic-messages",
        ...ownedAuth,
        streamSimple: (model) => {
          const output = createAssistantMessageEventStream();
          output.push(qlbUnavailable("anthropic", "unknown", model) as never);
          output.end();
          return output;
        },
      });
      return;
    }
    const source = createAnthropicSource({
      runGate: async (provider, retryAfter401Fp) => {
        const smoke = process.env.QLB_PI_OWNED_SMOKE === "1";
        const result = await runQlb(
          ["gate", provider, "--json",
            ...(smoke ? ["--no-refresh"] : []),
            ...(smoke || retryAfter401Fp === undefined ? [] : ["--retry-after-401", retryAfter401Fp])],
          ANTHROPIC_GATE_TIMEOUT_MS,
          { ...process.env, QLB_PI_TOKEN_CALL: "1" },
        );
        return { code: result.code, stdout: result.stdout, stderr: result.stderr };
      },
    });
    pi.unregisterProvider("anthropic");
    pi.registerProvider("anthropic", {
      api: "anthropic-messages",
      ...ownedAuth,
      streamSimple: (model, context, options) => {
        const output = createAssistantMessageEventStream();
        void (async () => {
          try {
            let access = await source.read();
            const decision: ResolveOk = {
              provider: "anthropic",
              accountId: access.accountId,
              model: model.id,
              reason: access.source,
            };
            lastDecision = decision;
            const callerOnPayload = options?.onPayload;
            const onPayload: SimpleStreamOptions["onPayload"] = async (
              payload: unknown,
              payloadModel: unknown,
            ) => {
              const upstream = callerOnPayload
                ? ((await callerOnPayload(payload, payloadModel as Model<Api>)) ??
                  payload)
                : payload;
              return shapeAnthropicOAuthPayload(upstream);
            };
            let accountChanged = false;
            const result = await streamWithAuthRetry({
              readAccess: () => access.token,
              startStream: (token) =>
                builtin(model, context, {
                  ...options,
                  headers: withoutAuthorization(options?.headers),
                  apiKey: token,
                  onPayload,
                  // SAN-211: a message-thread continue drops `system`, where
                  // onPayload puts the billing marker. Always send in full.
                  disableContinuation: true,
                }),
              // QLB owns token renewal; on one failed request, re-run its
              // gate with the rejected access generation's non-secret hash.
              resync: async () => {
                const smoke = ownedSmokeResync();
                if (smoke) return smoke;
                const next = await (source.read as (retryAfter401Fp?: string) => Promise<typeof access>)(accessFingerprint(access.token));
                // A retry never switches accounts: surface the original 401
                // and record nothing (spec rev 5, K6b r1 item 2).
                if (next.accountId !== access.accountId) {
                  accountChanged = true;
                  return { resynced: false, reason: "gate-source-account-changed" };
                }
                if (next.token === access.token) return { resynced: false, reason: "gate-source-unchanged" };
                access = next;
                return { resynced: true, reason: "gate-source-refreshed" };
              },
              onEvent: (event) => {
                output.push(event as never);
              },
              onResync: () => undefined,
            });
            if (accountChanged) return;
            recordOutcome({
              accountId: decision.accountId,
              model: model.id,
              outcome: result.outcome,
              ...(result.outcome === "failed" && result.error
                ? { error: result.error }
                : {}),
            });
          } catch (error) {
            const cause = error instanceof Error && typeof (error as Error & { causeCode?: unknown }).causeCode === "string"
              ? (error as Error & { causeCode: string }).causeCode
              : "unknown";
            recordOutcome({
              accountId: lastDecision?.accountId,
              model: model.id,
              outcome: "failed",
              error: "QLB gate anthropic unavailable",
            });
            output.push(qlbUnavailable("anthropic", cause, model) as never);
          } finally {
            output.end();
          }
        })();
        return output;
      },
    });
  }

  pi.on("after_provider_response", (event) => {
    const status = (event as { status?: unknown }).status;
    recordOutcome({
      kind: "after_provider_response",
      decisionId: lastDecision?.decisionId,
      accountId: lastDecision?.accountId,
      model: lastDecision?.model,
      provider: lastDecision?.provider,
      status,
      outcome: classifyHttpStatus(status),
    });
  });

  pi.registerCommand("qlb", {
    description:
      "QLB status / migrate status (read-only). Subcommands: status, migrate, expand",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const [sub] = args.trim().split(/\s+/);
      if (sub === "expand" || sub === "details") {
        try {
          toggleFooterExpand();
        } catch (err) {
          ctx.ui.notify(
            `qlb expand failed: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
        return;
      }
      try {
        const argv = sub === "migrate" ? ["migrate", "status", "--json"] : ["status", "--json"];
        const result = await runQlb(argv);
        ctx.ui.notify(
          result.stdout || result.stderr || "(no output)",
          result.code === 0 ? "info" : "error",
        );
      } catch (err) {
        ctx.ui.notify(
          `qlb command failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });

  // ctrl+q is app.message.followUp; ctrl+shift+letter is often indistinguishable
  // from ctrl+letter in tmux/legacy terminals. ctrl+alt+q is unused in Pi's
  // KEYBINDINGS and is the same class of binding as plan-mode's ctrl+alt+p.
  try {
    pi.registerShortcut(EXPAND_SHORTCUT, {
      description: "Toggle QLB footer details",
      handler: () => {
        toggleFooterExpand();
      },
    });
  } catch (err) {
    console.error("[qlb-pi] failed to register expand shortcut:", err);
  }

  const installFooter = (ctx: ExtensionContext) => {
    if (typeof ctx.ui.setFooter !== "function") return;
    try {
      ctx.ui.setFooter((tui, theme, footerData) => {
        let cachedAccount = readAccountFooterData({
          lastDecision,
          currentModel: footerModelId || ctx.model?.id,
        });
        let cachedHealth: HealthFooterData = readCheapHealth();
        let cachedExpand: ExpandPanelData | null = null;
        let expandFailed = false;
        let lastSnapKey = "";
        let disposed = false;
        let healthFetchedAt = 0;
        let healthInFlight = false;

        requestFooterRender = () => {
          if (!disposed) tui.requestRender();
        };

        const refreshExpand = () => {
          if (disposed) return;
          try {
            let sessionId: string | undefined;
            try {
              sessionId = ctx.sessionManager?.getSessionId?.() || undefined;
            } catch {
              sessionId = undefined;
            }
            cachedExpand = readExpandPanelData({ sessionId, limit: 5 });
            expandFailed = cachedExpand == null;
          } catch {
            cachedExpand = null;
            expandFailed = true;
          }
        };

        // Worktree-safe repo name, duplicated from anthropic-pool: Pi's jiti
        // loader cannot import across extensions. `git rev-parse --git-common-dir`
        // always resolves to the MAIN repo's .git even from a linked worktree.
        const repoNameCache = new Map<string, string>();
        const repoNamePending = new Set<string>();
        const resolveRepoName = (cwd: string) => {
          if (repoNameCache.has(cwd) || repoNamePending.has(cwd)) return;
          repoNamePending.add(cwd);
          try {
            const proc = spawn("git", [
              "-C",
              cwd,
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ]);
            let out = "";
            proc.stdout?.on("data", (d: Buffer) => {
              out += d.toString();
            });
            proc.on("close", (code) => {
              repoNamePending.delete(cwd);
              const commonDir = out.trim();
              const name =
                code === 0 && commonDir
                  ? basename(dirname(commonDir))
                  : cwd.split("/").pop() || cwd;
              repoNameCache.set(cwd, name);
              tui.requestRender();
            });
            proc.on("error", () => {
              repoNamePending.delete(cwd);
              repoNameCache.set(cwd, cwd.split("/").pop() || cwd);
              tui.requestRender();
            });
          } catch {
            repoNamePending.delete(cwd);
            repoNameCache.set(cwd, cwd.split("/").pop() || cwd);
          }
        };

        const refreshDoctor = () => {
          if (disposed || healthInFlight) return;
          healthInFlight = true;
          void runQlb(["doctor", "--json"], 12_000)
            .then((result) => {
              if (disposed) return;
              const parsed = parseDoctorJson(result.stdout);
              cachedHealth = {
                ...cachedHealth,
                ...parsed,
              };
              healthFetchedAt = Date.now();
              tui.requestRender();
            })
            .catch(() => {
              healthFetchedAt = Date.now();
            })
            .finally(() => {
              healthInFlight = false;
            });
        };

        const tick = () => {
          if (disposed) return;
          try {
            cachedAccount = readAccountFooterData({
              lastDecision,
              currentModel: footerModelId || ctx.model?.id,
            });
            const cheap = readCheapHealth();
            cachedHealth = {
              ...cachedHealth,
              ownedStores: cheap.ownedStores,
              accountCount: cheap.accountCount,
            };
          } catch {
            // fail-open: keep previous snapshot
          }
          if (footerExpanded) {
            refreshExpand();
          }
          if (Date.now() - healthFetchedAt > DOCTOR_REFRESH_MS) {
            refreshDoctor();
          }
          let usagePct = "";
          try {
            const usage = ctx.getContextUsage?.();
            usagePct =
              usage?.percent != null ? String(usage.percent) : "";
          } catch {
            // fail-open
          }
          let branch = "";
          try {
            branch = footerData.getGitBranch?.() || "";
          } catch {
            // fail-open
          }
          const key =
            JSON.stringify(cachedAccount) +
            "|" +
            JSON.stringify(cachedHealth) +
            "|" +
            (footerModelId || ctx.model?.id || "") +
            "|" +
            usagePct +
            "|" +
            branch +
            "|" +
            (repoNameCache.get(ctx.cwd) || "") +
            "|" +
            (footerExpanded ? "1" : "0") +
            "|" +
            (footerExpanded ? JSON.stringify(cachedExpand) : "");
          if (key !== lastSnapKey) {
            lastSnapKey = key;
            tui.requestRender();
          }
        };

        const timer = setInterval(tick, 5000);
        refreshDoctor();
        let unsub = () => {};
        try {
          unsub = footerData.onBranchChange(() => tui.requestRender());
        } catch {
          // fail-open: static branch until next tick
        }

        return {
          dispose: () => {
            disposed = true;
            if (requestFooterRender) requestFooterRender = null;
            clearInterval(timer);
            try {
              unsub();
            } catch {
              // already gone
            }
          },
          invalidate() {},
          render(width: number): string[] {
            try {
              const model =
                footerModelId ||
                ctx.model?.id ||
                cachedAccount?.model ||
                "no-model";
              const index = cachedAccount?.index ?? 0;
              let sessionId = "?";
              let contextPercent: number | null = null;
              let branch: string | null = null;
              try {
                sessionId = ctx.sessionManager?.getSessionId?.() || "?";
              } catch {
                // fail-open
              }
              try {
                const usage = ctx.getContextUsage?.();
                if (usage && typeof usage.percent === "number") {
                  contextPercent = usage.percent;
                }
              } catch {
                // fail-open
              }
              try {
                branch = footerData.getGitBranch?.() ?? null;
              } catch {
                // fail-open
              }
              try {
                resolveRepoName(ctx.cwd);
              } catch {
                // fail-open
              }
              const repo =
                repoNameCache.get(ctx.cwd) || ctx.cwd.split("/").pop() || ctx.cwd;
              const compact = buildFooterLines({
                width,
                session: { sessionId, repo, branch, contextPercent },
                account: cachedAccount,
                health: cachedHealth,
                model,
                paintAccount: (text) => accountFg(index, text),
                paintDim: (text) => theme.fg("dim", text),
                paintWarn: (text) => theme.fg("warning", text),
                paintAccent: (text) => theme.fg("accent", text),
                truncate: truncateToWidth,
                visible: visibleWidth,
              });
              if (!footerExpanded) return compact;
              try {
                if (!cachedExpand && !expandFailed) refreshExpand();
                const extra = buildExpandPanelLines({
                  width,
                  data: expandFailed ? null : cachedExpand,
                  health: cachedHealth,
                  selectedAccountId: cachedAccount?.accountId,
                  shortcut: EXPAND_SHORTCUT,
                  paintAccount: (text) => accountFg(index, text),
                  paintDim: (text) => theme.fg("dim", text),
                  paintWarn: (text) => theme.fg("warning", text),
                  paintAccent: (text) => theme.fg("accent", text),
                  truncate: truncateToWidth,
                });
                return [...extra, ...compact];
              } catch {
                return [
                  truncateToWidth("unable to load QLB details", width),
                  ...compact,
                ];
              }
            } catch {
              return ["", ""];
            }
          },
        };
      });
    } catch (err) {
      console.error("[qlb-pi] failed to install footer:", err);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setStatus("qlb", mode === "consume" ? "qlb-pi cswap" : "qlb-pi active");
    installFooter(ctx);
  });
}
