import type { LlmProvider } from "@loom/llm";
import { InMemoryContentStore } from "@loom/plugin-content";
import { McpClient } from "@loom/plugin-mcp";
import { FallbackProvider, OfflineLlmProvider } from "./llm/offline";
import { GeminiJsonProvider } from "./llm/provider";
import { env } from "./store/db";

// Shared singletons wired across config.ts (effect registration), flows, and
// the HTTP layer. The McpClient is lazy (no connection until first RPC), so
// module-import order doesn't matter as long as the MCP server is listening on
// GENUI_MCP_PORT before the first effect runs.

export const HTTP_PORT = Number(env("GENUI_HTTP_PORT", "8787"));
export const MCP_PORT = Number(env("GENUI_MCP_PORT", "8788"));
export const MCP_URL = `http://localhost:${MCP_PORT}`;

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

export const mcpClient = new McpClient({ transport: "http", url: MCP_URL });

/**
 * Reshape scripts live inline in each PrivateExecutionManifest (source of
 * truth: Postgres). This in-memory store is the sandbox's content-addressed
 * execution cache; ensureScript() re-puts idempotently before every eval.
 */
export const scripts = new InMemoryContentStore();

// Two provider instances so the agent and the single-shot effects get different
// thinking budgets. Single-shot compose/refine/intent are largely mechanical JSON
// emission (a small budget is plenty); the ReAct agent needs genuine multi-step
// reasoning (a larger budget) — and a tighter per-attempt deadline, since a stall
// multiplies across its iterations. Capping the budget is the dominant latency
// lever; both are env-tunable and default to accuracy-preserving (never zero).

const onFallback = (err: unknown): void =>
  console.warn(`[genui] Gemini unavailable, using offline fallback: ${String(err).slice(0, 160)}`);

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
 * The providers the effects actually use. GENUI_LLM_OFFLINE=1 forces the
 * deterministic offline provider; otherwise Gemini with an offline fallback on
 * quota/network failure — so generation keeps working when the model is down.
 */
export const offlineForced = process.env.GENUI_LLM_OFFLINE === "1" || !gemini.hasKey();
export const llm: LlmProvider = offlineForced
  ? new OfflineLlmProvider()
  : new FallbackProvider(gemini, new OfflineLlmProvider(), onFallback);
/** Provider for the agent effect (config.ts wires this into registerAgentRunEffect). */
export const agentLlm: LlmProvider = offlineForced
  ? new OfflineLlmProvider()
  : new FallbackProvider(agentGemini, new OfflineLlmProvider(), onFallback);

export async function ensureScript(source: string): Promise<{ __loomContent: string }> {
  const ref = await scripts.put(new TextEncoder().encode(source));
  return { __loomContent: ref.__loomContent };
}

export interface ToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaHash: string;
}

export async function listToolInfo(): Promise<ToolInfo[]> {
  const tools = await mcpClient.listTools();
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
