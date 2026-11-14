import { tool$ } from "@loomwork/core";
import type { ToolDefinition } from "@loomwork/core";
import { z } from "zod";
import { makeDomainTools } from "../domain/tools";

// ── Agent tool surface ───────────────────────────────────────────────────────
// genUI's read-only MCP tools, exposed to ReAct agents. Each tool's `id` MUST
// match the MCP tool name, because ADR 0087's loop dispatches a tool call as
// `ctx.execute({ toolId: <the model's chosen name> })` — so the id is what has to
// resolve to a registered effect (agents/loop.ts registers one per spec here) AND
// what the K2 grant row authorizes. These are the sampling/read tools — no
// mutating tools are exposed to agents.
//
// INPUT SCHEMAS ARE DERIVED, NOT COPIED. The domain MCP server (domain/tools.ts)
// is the one source of truth for each tool's arguments; `zodFromJsonSchema` turns
// its JSON Schema into the Zod schema loom needs. loom (R4/R4b) shows the model
// that schema's structure, validates every call against it BEFORE the effect runs,
// and returns a failure as an `isError` tool result the model can correct. A
// hand-written copy would drift (the old prose hints already had: they offered
// `granularity` on inventory.timeseries and `category` on sales.top_products, which
// the server does not take). Adding a property to a domain tool reaches the model
// with no edit here; a type the converter does not know throws at import.
//
// Descriptions: these are first-party tools (no `origin: "remote"`, no
// `jsonInputSchema`), so loom's third-party stripping does not apply — the model
// sees both the tool description and each property's `.describe()` text. That is
// deliberate: the text is genUI-authored and static, and the property notes (enum
// meaning, "default 10") are exactly what a model needs to call correctly.
// Do NOT route these through MCP discovery with `trustDescriptions: true`; that
// would extend trust to whatever the server announces.
//
// Two deliberate departures from the server's schema:
//  - `__user` (the RBAC key) is OMITTED and the object is `.strict()`: the model
//    can neither see nor supply it (a call carrying it fails validation). loop.ts
//    additionally drops it and injects the verified viewer, as defence in depth.
//  - `from` / `to` are described as "ISO timestamp OR relative token" because
//    loop.ts resolves `$now-30d` style tokens before the call; the server itself
//    only understands ISO. They stay plain strings so the token passes validation.

/** The server-only RBAC property; never part of the model-facing schema. */
const RESERVED_KEY = "__user";

/** Properties that take a time bound, which loop.ts resolves relative tokens for. */
const TIME_PROPS: Readonly<Record<string, string>> = {
  from: "start of the window (inclusive): ISO timestamp, or relative token like $now-30d",
  to: "end of the window (exclusive): ISO timestamp, or relative token like $now",
};

interface JsonProp {
  type?: string;
  enum?: unknown[];
  items?: { type?: string };
  description?: string;
}

/**
 * Keywords this converter understands. Anything else on a domain schema (minimum,
 * maximum, format, pattern, default, nullable, minItems, ...) would reach the
 * model unenforced if silently ignored, so it throws at import instead: widen the
 * converter (and the drift test) deliberately when the server grows a constraint.
 */
const SCHEMA_KEYS = new Set(["type", "properties", "required"]);
const PROP_KEYS = new Set(["type", "enum", "items", "description"]);
const ITEM_KEYS = new Set(["type"]);

function assertKeys(where: string, obj: object, allowed: ReadonlySet<string>): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new Error(
        `agent tool schema: unsupported JSON Schema keyword "${k}" at ${where} — extend zodFromJsonSchema before exposing it to the model`
      );
    }
  }
}

function zodFromProp(name: string, p: JsonProp): z.ZodTypeAny {
  assertKeys(`property "${name}"`, p, PROP_KEYS);
  if (p.items !== undefined) assertKeys(`items of "${name}"`, p.items, ITEM_KEYS);
  let t: z.ZodTypeAny;
  if (p.enum !== undefined) {
    if (p.type !== "string" || p.enum.length === 0 || !p.enum.every((v) => typeof v === "string")) {
      throw new Error(`agent tool schema: only non-empty string enums are supported ("${name}")`);
    }
    t = z.enum(p.enum as [string, ...string[]]);
  } else if (p.type === "string") t = z.string();
  else if (p.type === "number") t = z.number().finite();
  else if (p.type === "boolean") t = z.boolean();
  else if (p.type === "array" && p.items?.type === "string") t = z.array(z.string());
  else throw new Error(`agent tool schema: unsupported type for property "${name}"`);
  const description = TIME_PROPS[name] ?? p.description;
  return description !== undefined ? t.describe(description) : t;
}

/** Models routinely send "" or null for an optional argument they do not want to set. */
const absentWhenBlank = (v: unknown): unknown => (v === "" || v === null ? undefined : v);

/**
 * Convert a domain tool's JSON Schema (flat object of scalars / string arrays,
 * as `domain/tools.ts` `schema()` builds) to a strict Zod object, dropping the
 * reserved RBAC key. `""` / `null` on an OPTIONAL property count as absent (the
 * server already treats "" as "no filter"); a wrong non-empty value is still
 * refused. Throws on any keyword it does not map. Exported for the drift test.
 */
export function zodFromJsonSchema(schema: Record<string, unknown>): z.ZodObject<z.ZodRawShape> {
  assertKeys("the schema root", schema, SCHEMA_KEYS);
  const props = (schema.properties ?? {}) as Record<string, JsonProp>;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const shape: z.ZodRawShape = {};
  for (const [name, prop] of Object.entries(props)) {
    if (name === RESERVED_KEY) continue;
    const t = zodFromProp(name, prop);
    shape[name] = required.has(name) ? t : z.preprocess(absentWhenBlank, t.optional());
  }
  return z.object(shape).strict();
}

interface AgentToolSpec {
  id: string;
  /** What the tool is for, from the agent's point of view. Arguments live in the schema. */
  description: string;
}

export const AGENT_TOOL_SPECS: AgentToolSpec[] = [
  {
    id: "sales.summary",
    description:
      "Aggregate sales KPIs (gross revenue, order count, average order value) for a window.",
  },
  {
    id: "sales.revenue_timeseries",
    description: "Revenue and orders bucketed over time.",
  },
  {
    id: "sales.revenue_by_region",
    description: "Gross revenue grouped by region for a window.",
  },
  {
    id: "sales.top_products",
    description: "Top-selling products by units and revenue.",
  },
  {
    id: "inventory.levels",
    description: "Current inventory levels per SKU/warehouse.",
  },
  {
    id: "inventory.timeseries",
    description: "Total stock-on-hand bucketed over time.",
  },
];

const domainSchemas = new Map(makeDomainTools().map((t) => [t.name, t.inputSchema]));

/** The model-facing input schema for an agent tool, derived from the domain server's. */
export function agentInputSchema(id: string): z.ZodObject<z.ZodRawShape> {
  const schema = domainSchemas.get(id);
  if (schema === undefined) throw new Error(`agent tool "${id}" has no domain tool of that name`);
  return zodFromJsonSchema(schema);
}

const anyOutput = z.unknown();

export const AGENT_TOOLS: ToolDefinition[] = AGENT_TOOL_SPECS.map((t) =>
  tool$({
    id: t.id,
    name: t.id,
    description: t.description,
    inputSchema: agentInputSchema(t.id),
    outputSchema: anyOutput,
  })
);
