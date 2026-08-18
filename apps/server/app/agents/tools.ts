import { tool$ } from "@loom/core";
import type { ToolDefinition } from "@loom/core";
import { z } from "zod";

// ── Agent tool surface ───────────────────────────────────────────────────────
// genUI's read-only MCP tools, exposed to ReAct agents. Each tool's `id` MUST
// match the MCP tool name, because ADR 0087's loop dispatches a tool call as
// `ctx.execute({ toolId: <the model's chosen name> })` — so the id is what has to
// resolve to a registered effect (agents/loop.ts registers one per spec here) AND
// what the K2 grant row authorizes. The model sees only the id + description (no
// input schema), so the description carries the parameter hints. These are the
// sampling/read tools — no mutating tools are exposed to agents.

const anyInput = z.record(z.unknown());
const anyOutput = z.unknown();

interface AgentToolSpec {
  id: string;
  description: string;
}

export const AGENT_TOOL_SPECS: AgentToolSpec[] = [
  {
    id: "sales.summary",
    description:
      "Aggregate sales KPIs (gross revenue, order count, average order value) for a window. Params: from, to (ISO or relative like $now-30d), optional region (NA|EMEA|APAC|LATAM).",
  },
  {
    id: "sales.revenue_timeseries",
    description:
      "Revenue and orders bucketed over time. Params: from, to, granularity (hour|day|week), optional region.",
  },
  {
    id: "sales.revenue_by_region",
    description: "Gross revenue grouped by region for a window. Params: from, to.",
  },
  {
    id: "sales.top_products",
    description:
      "Top-selling products by units and revenue. Params: from, to, limit, optional region, optional category.",
  },
  {
    id: "inventory.levels",
    description:
      "Current inventory levels per SKU/warehouse. Params: optional low_stock_only (bool), optional skus (string[]).",
  },
  {
    id: "inventory.timeseries",
    description: "Total stock-on-hand bucketed over time. Params: from, to, granularity.",
  },
];

export const AGENT_TOOLS: ToolDefinition[] = AGENT_TOOL_SPECS.map((t) =>
  tool$({
    id: t.id,
    name: t.id,
    description: t.description,
    inputSchema: anyInput,
    outputSchema: anyOutput,
  })
);
