import { cpus } from "node:os";
import { TypedFailure } from "@loomwork/core";
import type { LlmProvider } from "@loomwork/llm";
import { McpClient } from "@loomwork/plugin-mcp";
import { DOMAIN_MCP_SECRET_HEADER } from "./domain/mcpServer";
import { domainMcpSecret } from "./http/auth";
import { CorpusLlmProvider, corpusDirFromEnv } from "./llm/corpus";
import { FallbackProvider, OfflineLlmProvider } from "./llm/offline";
import { GeminiJsonProvider } from "./llm/provider";
import { TieredContentStore } from "./store/content";
import { env } from "./store/db";

// Shared singletons wired across config.ts (effect registration), flows, and
// the HTTP layer. The McpClient is lazy (no connection until first RPC), so
// module-import order doesn't matter as long as the MCP server is listening on
// GENUI_MCP_PORT before the first effect runs.

export const HTTP_PORT = Number(env("GENUI_HTTP_PORT", "8787"));
export const MCP_PORT = Number(env("GENUI_MCP_PORT", "8788"));
/**
 * The domain MCP server is internal-only: it binds loopback and the in-process client
 * dials that same address (GENUI_MCP_HOST overrides the interface, e.g. a container
 * interface; an empty value falls back to loopback, never "every interface"). Not
 * "localhost": Node may resolve that to ::1 while the server listens on 127.0.0.1.
 */
export const MCP_HOST = env("GENUI_MCP_HOST", "127.0.0.1") || "127.0.0.1";
export const MCP_URL = `http://${MCP_HOST.includes(":") ? `[${MCP_HOST}]` : MCP_HOST}:${MCP_PORT}`;

// ── genUI as an MCP Apps server (outbound: any MCP host renders our dashboards) ─
// Distinct from MCP_PORT above, which is genUI's INBOUND domain-tool server.
/** Port for the MCP Apps server; `0` disables it. */
export const MCP_APPS_PORT = Number(env("GENUI_MCP_APPS_PORT", "8789"));
/** Path that marks app-originated (rendered-View) traffic. See `audienceOf`. */
export const MCP_APPS_APP_PATH = env("GENUI_MCP_APPS_APP_PATH", "/app");
/** Bearer token every MCP request must carry. Unset ⇒ open (loopback only). */
export const MCP_APPS_TOKEN = process.env.GENUI_MCP_APPS_TOKEN || undefined;
/** The genUI user that listings are scoped to and generations run as. */
export const MCP_APPS_PRINCIPAL = process.env.GENUI_MCP_APPS_PRINCIPAL || undefined;
/** Reviewed `ui://` template pin; a mismatch refuses to serve (drift, not surprise). */
export const MCP_APPS_TEMPLATE_PIN = process.env.GENUI_MCP_APPS_TEMPLATE_PIN || undefined;
/** MCP protocol version announced at `initialize` (MCP Apps ships with 2026-01-26). */
export const MCP_APPS_PROTOCOL_VERSION = env("GENUI_MCP_APPS_PROTOCOL_VERSION", "2026-01-26");

// ── Slack bot (genUI in a chat: intent in, dashboard out) ─────────────────────
// Socket Mode, so no public ingress is needed. Both tokens must be present or
// the bot stays off; there is no half-configured mode worth booting.
/** `xoxb-…` — the bot user's Web API token. */
export const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN || undefined;
/** `xapp-…` — the app-level token that opens a Socket Mode connection. */
export const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN || undefined;
/** The genUI user Slack requests run as (same rule as the MCP principal). */
export const SLACK_PRINCIPAL = process.env.GENUI_SLACK_PRINCIPAL || undefined;
/** Public origin for the "Open live dashboard" button, e.g. https://genui.example. */
export const PUBLIC_ORIGIN = process.env.GENUI_PUBLIC_ORIGIN || undefined;

export const mcpClient = new McpClient({
  transport: "http",
  url: MCP_URL,
  headers: { [DOMAIN_MCP_SECRET_HEADER]: domainMcpSecret() },
});

/**
 * The sandbox's content-addressed script store. Legacy manifests carry scripts
 * inline and ensureScript() re-puts them idempotently before every eval; a
 * loom-ui provider's QuickJS `scriptRef` is a content address that must survive
 * a restart, so main.ts attaches Postgres (app.content_blobs) behind the memory
 * tier at boot. Unit tests run memory-only (nothing attached).
 */
export const scripts = new TieredContentStore();

// Two provider instances so the agent and the single-shot effects get different
// thinking budgets. Single-shot compose/refine/intent are largely mechanical JSON
// emission (a small budget is plenty); the ReAct agent needs genuine multi-step
// reasoning (a larger budget) — and a tighter per-attempt deadline, since a stall
// multiplies across its iterations. Capping the budget is the dominant latency
// lever; both are env-tunable and default to accuracy-preserving (never zero).

// How many times the live provider has degraded to the offline fallback. Read as
// a DELTA around one generation to tell whether that generation was actually
// served by the model — see `llmFallbackCount`.
let fallbackCount = 0;

const onFallback = (err: unknown): void => {
  fallbackCount += 1;
  console.warn(`[genui] Gemini unavailable, using offline fallback: ${String(err).slice(0, 160)}`);
};

/**
 * A running count of degradations, for callers that need to know whether the
 * MODEL answered or the canned offline plan did.
 *
 * This distinction is invisible everywhere else: `FallbackProvider` degrades per
 * CALL, while the model label is chosen once at wiring time, so a quota-limited
 * generation would otherwise be recorded as a live-model result. The offline
 * plan validates perfectly, so those rows are all `clean` — a quality baseline
 * built from them reads as flawless precisely when the model is unavailable.
 *
 * Process-wide, so a delta taken around one generation can be attributed to a
 * CONCURRENT one instead. That over-reports degradation and never under-reports
 * it, which is the safe direction: a baseline that looks degraded gets
 * investigated, and one that looks clean does not.
 */
export function llmFallbackCount(): number {
  return fallbackCount;
}

/** The live Gemini provider for SINGLE-SHOT effects (also boot-log introspection:
 * hasKey/model). Lower thinking budget — these calls are near-mechanical. */
export const gemini = new GeminiJsonProvider({
  thinkingBudget: Number(env("GENUI_GEMINI_THINKING_BUDGET", "512")),
});

/** The live Gemini provider for the ReAct AGENT: larger thinking budget for
 * multi-step reasoning, tighter deadline to fail fast into the offline fallback. */
export const agentGemini = new GeminiJsonProvider({
  thinkingBudget: Number(env("GENUI_AGENT_THINKING_BUDGET", "2048")),
  requestTimeoutMs: Number(env("GENUI_AGENT_LLM_TIMEOUT_MS", "30000")),
});

/**
 * The deterministic provider offline mode uses.
 *
 * GENUI_LLM_CORPUS names a golden-plan directory (see llm/corpus.ts) and swaps
 * in the corpus provider, so a browser journey can ask for a specific recorded
 * plan by name instead of only ever seeing the one canned dashboard. It is a
 * TEST seam: unset — which is every deployment — this is `OfflineLlmProvider`
 * exactly as before, and the corpus is never read.
 */
const deterministic = (): LlmProvider => {
  const dir = corpusDirFromEnv();
  if (dir === undefined) return new OfflineLlmProvider();
  console.warn(`[genui] serving generated plans from the golden corpus at ${dir}`);
  return CorpusLlmProvider.fromDir(dir);
};

/**
 * The providers the effects actually use. GENUI_LLM_OFFLINE=1 forces the
 * deterministic offline provider; otherwise Gemini with an offline fallback on
 * quota/network failure — so generation keeps working when the model is down.
 */
export const offlineForced = process.env.GENUI_LLM_OFFLINE === "1" || !gemini.hasKey();
export const llm: LlmProvider = offlineForced
  ? deterministic()
  : new FallbackProvider(gemini, deterministic(), onFallback);
/** Provider for the agent model effect (config.ts wires this into registerAgentLoopEffects). */
export const agentLlm: LlmProvider = offlineForced
  ? deterministic()
  : new FallbackProvider(agentGemini, deterministic(), onFallback);

/**
 * What produced this generation, for a quality baseline to group on.
 *
 * A baseline is only meaningful within one model — comparing last week's
 * numbers against a different model measures the swap, not a regression — and
 * offline generation must be labelled as such so canned plans never dilute the
 * live rates.
 */
export function activeModelLabel(): string {
  if (corpusDirFromEnv() !== undefined) return "corpus";
  return offlineForced ? "offline" : gemini.modelName;
}

export async function ensureScript(source: string): Promise<{ __loomContent: string }> {
  const ref = await scripts.put(new TextEncoder().encode(source));
  return { __loomContent: ref.__loomContent };
}

/**
 * Resource ceilings for every LLM-authored reshape script. Asserted explicitly
 * rather than inherited from the plugin, because an LLM-authored script is
 * untrusted input and the defaults are loom's judgement, not ours.
 *
 * `maxOutputBytes` bounds what a script EMITS (the other three bound what it
 * consumes). It matters beyond the sandbox: a script's return value becomes a
 * durable STEP_COMPLETED payload in the append-only log on the durable hydrate
 * and validate paths, so an unbounded one lets a single widget bloat the log.
 * 4 MiB, not loom's 1 MiB default — a wide data_table over a long range is
 * legitimately a few MB of JSON, and a viewer whose dashboard silently stopped
 * rendering is a worse failure than a large row. Raise it here, in one place,
 * if a real widget ever needs more.
 *
 * `wallClockMs` and `maxOutputBytes` are COUPLED — raise one and you must raise
 * the other. QuickJS evaluation is synchronous and cannot yield, so this is also
 * the longest a single reshape blocks whichever thread runs it — the server's
 * own, until {@link SANDBOX_WORKERS} moved it off. Measured, reshaping a
 * table to canonical shape: 2k rows / 0.11 MiB ≈ 18 ms, 20k rows / 1.1 MiB
 * ≈ 112 ms, 60k rows / 3.4 MiB ≈ 337 ms. A script emitting just under the 4 MiB
 * ceiling therefore needs a few hundred ms, and a wall clock below that would
 * kill the exact widget the raised ceiling exists to permit. 1 s leaves ~3x
 * headroom over the largest permitted output on slower hardware than a dev Mac,
 * while halving the window a runaway script can hold a thread for.
 *
 * `interruptBudget` is effectively unreachable at these settings and is kept as
 * a backstop, not a working guard: a tight `while (true)` makes ~2.6k interrupt
 * callbacks per second, so the wall clock always trips first. Harmless — both
 * kinds route to drift-repair identically (only `output` is special-cased, see
 * {@link isOutputCeiling}) — but do not read a `cpu` kill as reachable in prod;
 * the tests that exercise that channel override the budget to force it.
 *
 * NOTE: the wall clock is a SOFT bound IN-ENGINE. It is only checked when QuickJS
 * invokes the interrupt handler, so a script doing very large work between
 * callbacks can overshoot it — an allocation-heavy loop was observed running ~2 s
 * regardless of this value, terminating on `memoryBytes` rather than the clock.
 * With {@link SANDBOX_WORKERS} on, the pool terminates the worker outright at
 * `wallClockMs + hardKillGraceMs`, which is what actually bounds that class.
 */
export const SANDBOX_LIMITS = {
  memoryBytes: 32 * 1024 * 1024,
  interruptBudget: 10_000,
  wallClockMs: 1_000,
  maxOutputBytes: 4 * 1024 * 1024,
} as const;

/**
 * Did the sandbox refuse this script because its OUTPUT hit the ceiling?
 *
 * Kept apart from the other `limitExceeded` kinds on purpose. cpu/memory/wallClock
 * describe a script that is doing too much work, and an LLM can plausibly rewrite it
 * cheaper — that is a legitimate repair. An output overrun describes a script that is
 * correct and a result that is large: the repair agent is never told about the ceiling,
 * so it would author the same script again, and the caller would spend an LLM round-trip
 * per dashboard open to arrive back here. Surface it as the resource ceiling it is.
 */
/** Shown on a widget whose reshape output exceeded {@link SANDBOX_LIMITS}.maxOutputBytes. */
export const OUTPUT_CEILING_MESSAGE =
  "this widget's data exceeds the size limit — narrow the date range or filters";

export function isOutputCeiling(err: unknown): boolean {
  return (
    err instanceof TypedFailure &&
    err.channel === "limitExceeded" &&
    (err.payload as { kind?: string } | undefined)?.kind === "output"
  );
}

export interface ToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaHash: string;
}

export async function listToolInfo(): Promise<ToolInfo[]> {
  // loom R4b: `listTools` skips (with a process warning) any tool whose name is not provider-safe,
  // `^[A-Za-z0-9_-]{1,64}$`, because it assumes the list is handed to a model as tool declarations.
  // genUI's domain tools are dotted (`sales.summary`), and this list is only prompt TEXT for the
  // composer plus the schema pins `mcpInvoke$` re-checks: no provider ever sees a name as a tool
  // declaration, so keep every tool the server offers.
  const tools = await mcpClient.listTools({ anyToolName: true });
  return tools.map((t) => ({
    name: t.definition.id,
    description: t.definition.description,
    inputSchema: t.jsonInputSchema,
    schemaHash: t.schemaHash,
  }));
}

/** Tool documentation block for the composer/refiner prompts. */
export function formatToolDocs(tools: ToolInfo[]): string {
  return tools
    .map((t) => `### ${t.name}\n${t.description}\nINPUT SCHEMA: ${JSON.stringify(t.inputSchema)}`)
    .join("\n\n");
}

/**
 * Worker threads the sandbox evaluates reshape scripts on (loom ADR 0089).
 *
 * On by default. QuickJS evaluation is synchronous and cannot yield, so
 * in-process a reshape holds the server's event loop for its whole duration and
 * `fanout(..., { limit: 4 })` in validatePlan is fictitious concurrency — four
 * invocations in flight, one evaluation running. Measured on four concurrent
 * CPU-bound reshapes: in-process 1291 ms wall with the loop unavailable for
 * 1287 ms of it; on four workers, 337 ms with the loop unavailable for 4 ms.
 *
 * It also supplies the hard kill the in-engine guards structurally cannot: see
 * the soft-bound note on {@link SANDBOX_LIMITS}.
 *
 * Capped at 4 to match validatePlan's fanout limit — more threads than the
 * fan-out will ever use is memory (a WASM heap each) for no throughput — and one
 * core is left for the event loop that has to marshal the results.
 *
 * `GENUI_SANDBOX_WORKERS=0` puts evaluation back in-process. Kept as an escape
 * hatch rather than a supported mode: if the pool ever misbehaves in production,
 * the fallback is a restart with one env var, not a deploy.
 */
export const SANDBOX_WORKERS = ((): number => {
  const raw = process.env.GENUI_SANDBOX_WORKERS;
  if (raw === undefined || raw === "") return Math.max(1, Math.min(4, cpus().length - 1));
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 0) {
    // Refuse rather than fall back: a typo here would silently return the server
    // to the behaviour this exists to fix, and nothing would say so.
    throw new Error(`GENUI_SANDBOX_WORKERS must be a non-negative integer (got "${raw}")`);
  }
  return count;
})();
