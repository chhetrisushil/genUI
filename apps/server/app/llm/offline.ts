import { inferComponent } from "@genui/shared";
import {
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmStreamChunk,
  textOf,
} from "@loomwork/llm";
import { isQuotaError } from "./provider";

// ── Offline fallback provider ────────────────────────────────────────────────
// A deterministic, key-free LlmProvider so generate/refine keep working when
// Gemini is unavailable (no key, or rate-limited). It routes on the system
// prompt and returns valid JSON for each contract. Output is a sensible default
// (not tailored to arbitrary prompts) and is labelled as an offline fallback so
// the user knows the agent didn't run.

function reply(obj: unknown): LlmResponse {
  return { content: JSON.stringify(obj), stopReason: "end_turn" };
}

// A coherent default sales + inventory dashboard over the real MCP toolset,
// including one dependent node (stock health depends on the top-products list).
const DEFAULT_COMPONENTS = [
  {
    id: "revenue_trend",
    type: "timeseries_chart",
    title: "Revenue & Orders — daily",
    role: "what",
    position: { x: 0, y: 0, w: 8, h: 4 },
    priority: "P0",
    config: {},
    // No reshapeScript — sales.revenue_timeseries → timeseries_chart is built in.
    dataPlan: {
      tool: "sales.revenue_timeseries",
      params: { from: "$now-30d", to: "$now", granularity: "day" },
      dependsOn: [],
    },
  },
  {
    id: "revenue_summary",
    type: "metric_card",
    title: "Revenue (30d)",
    role: "what",
    position: { x: 8, y: 0, w: 4, h: 2 },
    priority: "P1",
    config: {},
    dataPlan: { tool: "sales.summary", params: { from: "$now-30d", to: "$now" }, dependsOn: [] },
  },
  {
    id: "stock_status",
    type: "status_card",
    title: "Top-seller stock health",
    role: "why",
    position: { x: 8, y: 2, w: 4, h: 2 },
    priority: "P1",
    config: {},
    dataPlan: {
      tool: "inventory.levels",
      params: {
        skus: [
          "{{nodes.top_products.output.rows[0].sku}}",
          "{{nodes.top_products.output.rows[1].sku}}",
        ],
      },
      dependsOn: ["top_products"],
      reshapeScript:
        '(() => { const low = input.items.filter(i => i.qty <= i.reorder_point); return { type: "status", level: low.length > 1 ? "critical" : low.length === 1 ? "warning" : "ok", headline: low.length === 0 ? "Top sellers well stocked" : low.length + " top-seller position(s) at reorder point", detail: low.slice(0, 3).map(i => i.sku + " @ " + i.warehouse).join(", ") || undefined }; })()',
    },
  },
  {
    id: "low_stock",
    type: "data_table",
    title: "Stockout risk",
    role: "why",
    position: { x: 0, y: 4, w: 6, h: 4 },
    priority: "P1",
    config: {},
    // inventory.levels → data_table is built in.
    dataPlan: { tool: "inventory.levels", params: { low_stock_only: true }, dependsOn: [] },
  },
  {
    id: "by_region",
    type: "bar_chart",
    title: "Revenue by region (30d)",
    role: "why",
    position: { x: 6, y: 4, w: 6, h: 4 },
    priority: "P1",
    config: {},
    dataPlan: {
      tool: "sales.revenue_by_region",
      params: { from: "$now-30d", to: "$now" },
      dependsOn: [],
    },
  },
  {
    id: "top_products",
    type: "data_table",
    title: "Top products (30d)",
    role: "why",
    position: { x: 0, y: 8, w: 12, h: 4 },
    priority: "P2",
    config: {},
    dataPlan: {
      tool: "sales.top_products",
      params: { from: "$now-30d", to: "$now", limit: 8 },
      dependsOn: [],
    },
  },
];

// A dashboard fronted by an interactive control panel: the offline stand-in for
// the LLM authoring a "controls" widget. The panel's `granularity` field binds to
// the timeseries widget's granularity param, so applying it re-buckets the chart
// in place (no generation) — exercising the parameter-filter subsystem.
const FILTER_COMPONENTS = [
  {
    id: "filters",
    type: "controls",
    title: "Filters",
    role: "what",
    position: { x: 0, y: 0, w: 12, h: 2 },
    priority: "P0",
    config: {
      controls: {
        submitLabel: "Apply",
        fields: [
          {
            name: "granularity",
            label: "Granularity",
            kind: "select",
            default: "day",
            options: ["day", "week"],
          },
        ],
      },
    },
  },
  {
    id: "revenue_trend",
    type: "timeseries_chart",
    title: "Revenue & Orders",
    role: "what",
    position: { x: 0, y: 2, w: 12, h: 4 },
    priority: "P0",
    config: {},
    dataPlan: {
      tool: "sales.revenue_timeseries",
      params: { from: "$now-30d", to: "$now", granularity: "day" },
      dependsOn: [],
    },
  },
  {
    id: "top_products",
    type: "data_table",
    title: "Top products (30d)",
    role: "why",
    position: { x: 0, y: 6, w: 12, h: 4 },
    priority: "P1",
    config: {},
    dataPlan: {
      tool: "sales.top_products",
      params: { from: "$now-30d", to: "$now", limit: 8 },
      dependsOn: [],
    },
  },
];

const OFFLINE_NOTE =
  "(Offline fallback — Gemini was unavailable, so I built a standard sales & inventory overview. Refine it or retry when the model is back.)";

/** Reshape scripts for no-code remap onto the known tools (offline mode). */
function reshapeFor(tool: string): string | undefined {
  const map: Record<string, string> = {
    "sales.revenue_timeseries":
      '(() => ({ type: "timeseries", series: [ { label: "Revenue", unit: "USD", points: input.buckets.map(b => ({ timestamp: b.ts, value: b.gross_cents / 100 })) } ] }))()',
    "inventory.timeseries":
      '(() => ({ type: "timeseries", series: [ { label: "Stock on hand", unit: "units", points: input.buckets.map(b => ({ timestamp: b.ts, value: b.total_qty })) } ] }))()',
    "sales.summary":
      '(() => ({ type: "metric", value: input.gross_cents / 100, unit: "USD", label: "Gross revenue", deltaPct: input.delta_pct_vs_prev }))()',
    "sales.revenue_by_region":
      '(() => ({ type: "bars", unit: "USD", bars: input.rows.map(r => ({ label: r.region, value: r.gross_cents / 100 })) }))()',
    "sales.top_products":
      '(() => ({ type: "table", columns: ["SKU", "Product", "Category", "Units", "Revenue"], rows: input.rows.map(r => [r.sku, r.name, r.category, r.units, r.gross_cents / 100]) }))()',
    "inventory.levels":
      '(() => ({ type: "table", columns: ["SKU", "Product", "Warehouse", "Qty", "Reorder at"], rows: input.items.slice(0, 15).map(i => [i.sku, i.name, i.warehouse, i.qty, i.reorder_point]) }))()',
  };
  return map[tool];
}

/**
 * A reshape script for a tool whose result is wanted as a STATUS card (the contract in the request
 * says `"type": "status"`). Only where a builtin reshaper does not exist for the pair, so a no-code
 * bind-to-tool really exercises the script path (the authoring itest binds `inventory.levels` to a
 * status card): the model-authored, sandbox-proven, content-addressed reshape.
 */
function statusReshapeFor(tool: string): string | undefined {
  if (tool !== "inventory.levels") return undefined;
  return '(() => { const low = input.items.filter(i => i.qty <= i.reorder_point); return { type: "status", level: low.length > 1 ? "critical" : low.length === 1 ? "warning" : "ok", headline: low.length === 0 ? "Stock is healthy" : low.length + " position(s) at reorder point", detail: low.slice(0, 3).map(i => i.sku + " @ " + i.warehouse).join(", ") || undefined }; })()';
}

export class OfflineLlmProvider implements LlmProvider {
  async complete(request: LlmRequest): Promise<LlmResponse> {
    // Tool-calling (ReAct agent) requests can't be served offline — there's no
    // model to decide which tool to call. Return a safe terminal turn (end_turn,
    // no tool calls) so the ReAct loop ends after one turn and degrades gracefully
    // instead of throwing. Callers must tolerate a zero-tool-call agent turn.
    if (request.tools && request.tools.length > 0) {
      return {
        content:
          "Offline fallback — tool-calling agents are unavailable without a live model, so no tools were run.",
        stopReason: "end_turn",
      };
    }

    const system = [
      ...request.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)),
      request.system ?? "",
    ].join("\n");
    const user = request.messages
      .filter((m) => m.role !== "system")
      .map((m) => textOf(m.content))
      .join("\n");

    // Wizard planner → a generic multi-step wizard plan (offline stand-in for
    // the LLM's authored wizard). Checked FIRST: WIZARD_SYSTEM also contains
    // "Turn the user's request", which the dashboard-plan branch below matches.
    if (/wizard planner/.test(system)) {
      return reply({
        title: "Report wizard",
        promptTemplate:
          "A {{metric}} report for {{regions}} over the {{timeframe}}. Include a headline KPI, a trend over time, and a supporting table.",
        steps: [
          {
            id: "scope",
            title: "What to measure",
            question: "What should this report focus on?",
            form: {
              submitLabel: "Next",
              fields: [
                {
                  name: "metric",
                  label: "Primary metric",
                  kind: "select",
                  required: true,
                  default: "revenue",
                  options: ["revenue", "orders", "inventory levels", "top products"],
                },
                {
                  name: "timeframe",
                  label: "Timeframe",
                  kind: "select",
                  required: true,
                  default: "last 30 days",
                  options: ["last 7 days", "last 30 days", "last 90 days"],
                },
              ],
            },
          },
          {
            id: "segment",
            title: "How to slice it",
            question: "Which regions should it cover?",
            form: {
              submitLabel: "Generate report",
              fields: [
                {
                  name: "regions",
                  label: "Regions",
                  kind: "multiselect",
                  required: true,
                  options: ["NA", "EMEA", "APAC", "LATAM"],
                },
              ],
            },
          },
        ],
      });
    }

    if (/complete dashboard plan|Turn the user's request/.test(system)) {
      // A request for an interactive form → a form-view plan (offline stand-in
      // for the LLM's form output). Match only the user's REQUEST, not the widget
      // catalogue that follows it (which also mentions the "form" widget).
      const requestPart = user.split(/WIDGET CATALOGUE/i)[0];
      if (/\bfilter\b|\bcontrol panel\b/i.test(requestPart)) {
        return reply({
          title: "Sales Overview — filterable",
          summary: `A sales overview with a control panel to re-scope it. ${OFFLINE_NOTE}`,
          components: FILTER_COMPONENTS,
        });
      }
      if (/\bform\b/i.test(requestPart)) {
        return reply({
          title: "Report builder",
          summary: `Fill in the form to generate a custom report. ${OFFLINE_NOTE}`,
          views: [{ id: "form", kind: "form", title: "Build a report" }],
          components: [
            {
              id: "report_form",
              type: "form",
              title: "Build a report",
              role: "what",
              position: { x: 0, y: 0, w: 12, h: 6 },
              viewId: "form",
              priority: "P0",
              config: {
                form: {
                  submitLabel: "Generate dashboard",
                  fields: [
                    {
                      name: "metric",
                      label: "Focus metric",
                      kind: "select",
                      required: true,
                      default: "revenue",
                      options: ["revenue", "orders", "inventory levels", "top products"],
                    },
                    {
                      name: "timeframe",
                      label: "Timeframe",
                      kind: "select",
                      required: true,
                      default: "last 30 days",
                      options: ["last 7 days", "last 30 days", "last 90 days"],
                    },
                    {
                      name: "region",
                      label: "Region",
                      kind: "select",
                      default: "all regions",
                      options: ["all regions", "NA", "EMEA", "APAC", "LATAM"],
                    },
                  ],
                },
                submit: {
                  label: "Generate dashboard",
                  promptTemplate:
                    "A dashboard focused on {{metric}} for {{region}} over the {{timeframe}}",
                },
              },
            },
          ],
        });
      }
      return reply({
        title: "Sales & Inventory Overview",
        summary: `Standard sales & inventory dashboard. ${OFFLINE_NOTE}`,
        components: DEFAULT_COMPONENTS,
      });
    }

    // Authoring-blueprint refinement (a layout TREE, not a dashboard plan): a deterministic stand-in
    // for the model that understands three phrasings — "add <thing>", "remove <node id>" and
    // "rename <node id> to <title>" — and nothing else (no edits ⇒ the flow reports it could not
    // apply the change, as a real model's refusal would). Checked BEFORE the dashboard refiner,
    // whose pattern this system prompt also matches.
    if (/layout refinement agent/.test(system)) {
      const m =
        /CURRENT LAYOUT:\n([\s\S]*?)\n\nINSTRUCTION:\n([\s\S]*?)\n\nProduce the edits now/.exec(
          user
        );
      const lines = (m?.[1] ?? "").split("\n");
      const ids = lines.flatMap((l) => {
        const hit = /^\s*- (\S+) \[/.exec(l);
        return hit ? [hit[1] as string] : [];
      });
      const rootId = ids[0] ?? "root";
      const text = (m?.[2] ?? "").trim();
      const lower = text.toLowerCase();
      const unquote = (v: string): string => v.trim().replace(/^["']|["']$/g, "");
      const edits: unknown[] = [];
      let summary = "I could not map that instruction to an edit offline.";
      const rename = /^(?:rename|retitle)\s+(\S+)\s+(?:to|as)\s+(.+)$/i.exec(text);
      const remove = /^(?:remove|delete)\s+(\S+)$/i.exec(text);
      if (rename && ids.includes(rename[1] as string)) {
        edits.push({ op: "setTitle", node: rename[1], title: unquote(rename[2] as string) });
        summary = `Renamed ${rename[1]}.`;
      } else if (remove && ids.includes(remove[1] as string) && remove[1] !== rootId) {
        edits.push({ op: "remove", node: remove[1] });
        summary = `Removed ${remove[1]}.`;
      } else if (/^add\b/.test(lower)) {
        const label = unquote(text.replace(/^add\s+(?:an?\s+|the\s+)?/i, "")).slice(0, 60);
        edits.push({
          op: "add",
          parent: rootId,
          component: inferComponent(label),
          title: label || "New widget",
        });
        summary = `Added "${label || "New widget"}".`;
      }
      return reply({ summary: `${summary} ${OFFLINE_NOTE}`, edits });
    }

    if (/refinement agent/.test(system)) {
      const planMatch =
        /CURRENT DASHBOARD PLAN:\n(\{[\s\S]*?\})\n\n(?:WIDGET CATALOGUE|AVAILABLE)/.exec(user);
      const plan = planMatch
        ? (JSON.parse(planMatch[1]) as { components: unknown[] })
        : { components: DEFAULT_COMPONENTS };
      const raw = /USER INSTRUCTION: ([^\n]*)/.exec(user)?.[1] ?? "";
      const instruction = raw.toLowerCase();
      // Like a real model, the reply may quote the user: a "quoted phrase" in the instruction is
      // echoed verbatim (the privacy itest proves a viewer never reads it).
      const quoted = /"([^"]+)"/.exec(raw)?.[1];
      const echo = quoted === undefined ? "" : ` Done as requested: "${quoted}".`;
      const components = plan.components as Array<Record<string, any>>;
      if (/emea|region/.test(instruction)) {
        const regional = new Set([
          "sales.revenue_timeseries",
          "sales.summary",
          "sales.top_products",
          "inventory.levels",
          "inventory.timeseries",
        ]);
        const region = /emea/.test(instruction)
          ? "EMEA"
          : /apac/.test(instruction)
            ? "APAC"
            : /latam/.test(instruction)
              ? "LATAM"
              : "NA";
        return reply({
          summary: `Filtered widgets to ${region}.${echo} ${OFFLINE_NOTE}`,
          components: components.map((c) =>
            regional.has(c.dataPlan?.tool)
              ? { ...c, dataPlan: { ...c.dataPlan, params: { ...c.dataPlan.params, region } } }
              : c
          ),
        });
      }
      return reply({
        summary: `I can't compose new widgets offline, so I left the layout unchanged.${echo} ${OFFLINE_NOTE}`,
        components,
      });
    }

    if (/data-mapping agent|schema-drift repair agent/.test(system)) {
      const tool = /(?:TARGET )?TOOL:\s*([^\n]+)/.exec(user)?.[1]?.trim() ?? "";
      const script =
        (/"type": "status"/.test(user) ? statusReshapeFor(tool) : undefined) ?? reshapeFor(tool);
      if (script) return reply({ reshapeScript: script });
      // Best-effort passthrough; validation will reject and the caller reports it.
      return reply({ reshapeScript: "(() => input)()" });
    }

    // Legacy intent/compose effects (unused by the merged generate flow).
    if (/intent parser/.test(system)) {
      return reply({
        title: "Sales & Inventory Overview",
        timerange: { from: "$now-30d", to: "$now", granularity: "day" },
        filters: {},
        what: [{ metric: "revenue", description: "gross revenue trend" }],
        why: [{ metric: "inventory", description: "stock levels" }],
      });
    }
    return reply({ summary: OFFLINE_NOTE, components: DEFAULT_COMPONENTS });
  }
}

// ── Fallback wrapper ─────────────────────────────────────────────────────────
// Try the primary (Gemini) provider; on a quota/rate-limit or network error,
// delegate to the offline provider so the app degrades gracefully instead of
// erroring. Genuine bad-request errors (4xx other than 429) rethrow — we don't
// want to mask real bugs behind the offline default.

export class FallbackProvider implements LlmProvider {
  constructor(
    private readonly primary: LlmProvider,
    private readonly offline: LlmProvider,
    private readonly onFallback?: (err: unknown) => void
  ) {}

  async complete(request: LlmRequest): Promise<LlmResponse> {
    try {
      return await this.primary.complete(request);
    } catch (err) {
      if (this.isDegraded(err)) {
        this.onFallback?.(err);
        return this.offline.complete(request);
      }
      throw err;
    }
  }

  /**
   * The streamed turn, with the SAME degrade-to-offline policy.
   *
   * This method has to exist for streaming to happen at all, and its absence was
   * silent: loom's `createLlmEffect` uses `complete` whenever
   * `provider.stream === undefined` — deliberately, so swapping a provider can
   * never turn into a runtime failure. genUI wires a `FallbackProvider`, not the
   * Gemini provider, so `GENUI_LLM_STREAM=1` switched on a path that then chose
   * `complete` anyway. Nothing failed; it just never streamed.
   *
   * FALLBACK IS ONLY POSSIBLE BEFORE THE FIRST DELTA. Once a chunk has been
   * yielded the caller holds partial text, and quietly restarting on the offline
   * provider would either duplicate it or replace a real answer with a canned
   * one mid-sentence. After that point the error propagates, exactly as it would
   * on a non-fallback provider. Every degradable failure here — quota, DNS,
   * connection refused — happens on the HTTP status or the connect, before any
   * body is read, so the window covers the cases that actually degrade.
   */
  async *stream(request: LlmRequest): AsyncIterable<LlmStreamChunk> {
    if (this.primary.stream === undefined) {
      // A primary that cannot stream still has to honour the fallback policy, so
      // route through `complete` and present the result as one chunk sequence.
      yield* asChunks(await this.complete(request));
      return;
    }
    let delivered = false;
    try {
      for await (const chunk of this.primary.stream(request)) {
        delivered = true;
        yield chunk;
      }
    } catch (err) {
      if (delivered || !this.isDegraded(err)) throw err;
      this.onFallback?.(err);
      yield* asChunks(await this.offline.complete(request));
    }
  }

  /** Quota exhaustion or a dead host — the two things offline mode exists for. */
  private isDegraded(err: unknown): boolean {
    return isQuotaError(err) || err instanceof TypeError; // TypeError = fetch failed
  }
}

/**
 * Present a completed response as the chunk sequence a stream would have
 * produced: the text as one delta, then exactly one terminal chunk carrying the
 * fields a ReAct loop branches on. `assembleStream` refuses anything else.
 */
function* asChunks(res: LlmResponse): Generator<LlmStreamChunk> {
  if (res.content.length > 0) yield { delta: res.content, done: false };
  yield {
    delta: "",
    done: true,
    ...(res.toolCalls !== undefined && { toolCalls: res.toolCalls }),
    ...(res.stopReason !== undefined && { stopReason: res.stopReason }),
    ...(res.usage !== undefined && { usage: res.usage }),
  };
}
