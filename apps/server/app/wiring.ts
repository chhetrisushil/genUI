import type { LlmProvider } from "@loom/llm";
import { InMemoryContentStore } from "@loom/plugin-content";
import { McpClient } from "@loom/plugin-mcp";
import { env } from "./store/db";
import { GeminiJsonProvider } from "./llm/provider";
import { FallbackProvider, OfflineLlmProvider } from "./llm/offline";

// Shared singletons wired across config.ts (effect registration), flows, and
// the HTTP layer. The McpClient is lazy (no connection until first RPC), so
// module-import order doesn't matter as long as the MCP server is listening on
// GENUI_MCP_PORT before the first effect runs.

export const HTTP_PORT = Number(env("GENUI_HTTP_PORT", "8787"));
export const MCP_PORT = Number(env("GENUI_MCP_PORT", "8788"));
export const MCP_URL = `http://localhost:${MCP_PORT}`;

export const mcpClient = new McpClient({ transport: "http", url: MCP_URL });

/**
 * Reshape scripts live inline in each PrivateExecutionManifest (source of
 * truth: Postgres). This in-memory store is the sandbox's content-addressed
 * execution cache; ensureScript() re-puts idempotently before every eval.
 */
export const scripts = new InMemoryContentStore();

/** The live Gemini provider (kept for boot-log introspection: hasKey/model). */
export const gemini = new GeminiJsonProvider();

/**
 * The provider the effects actually use. GENUI_LLM_OFFLINE=1 forces the
 * deterministic offline provider; otherwise Gemini with an offline fallback on
 * quota/network failure — so generation keeps working when the model is down.
 */
export const offlineForced = process.env.GENUI_LLM_OFFLINE === "1" || !gemini.hasKey();
export const llm: LlmProvider = offlineForced
  ? new OfflineLlmProvider()
  : new FallbackProvider(gemini, new OfflineLlmProvider(), (err) =>
      console.warn(`[genui] Gemini unavailable, using offline fallback: ${String(err).slice(0, 160)}`)
    );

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
    .map(
      (t) =>
        `### ${t.name}\n${t.description}\nINPUT SCHEMA: ${JSON.stringify(t.inputSchema)}`
    )
    .join("\n\n");
}
