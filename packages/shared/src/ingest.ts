/**
 * Ingestion (GenUI Authoring Platform §4). Four input families — Figma, PRD,
 * prompt, screenshot — converge on ONE intermediate representation: a layout
 * tree whose widget nodes carry semantic labels but NO data bindings. The IR is
 * then mapped deterministically onto an authoring tree (`authoring/ingest.ts`, an unbound
 * Experience): data wiring is a later, separate concern (bind/remap ops).
 *
 * Everything here is pure and isomorphic. The Figma adapter is fully deterministic (no model); the PRD/prompt path uses the text
 * model server-side but falls back to `heuristicTextToIR` here when offline, and
 * the same heuristic seeds the low-fidelity screenshot sketch.
 */
import { z } from "zod";

/** Where an authoring version came from (the `meta.sourceKind` of a created version). */
export const SourceKind = z.enum([
  "figma",
  "stitch",
  "screenshot",
  "prd",
  "prompt",
  "merge",
  "repair",
]);
export type SourceKind = z.infer<typeof SourceKind>;

// ── The closed component vocabulary the IR may target ────────────────────────
export const INGEST_COMPONENTS = [
  "metric_card",
  "timeseries_chart",
  "bar_chart",
  "data_table",
  "status_card",
] as const;
export type IngestComponent = (typeof INGEST_COMPONENTS)[number];

// ── IR schema ────────────────────────────────────────────────────────────────

export interface IRSlot {
  kind: "slot";
  label: string;
  component?: string;
  role?: "what" | "why";
  span?: number;
}
export interface IRContainer {
  kind: "container";
  direction: "row" | "column" | "grid";
  label?: string;
  span?: number;
  children: IRNode[];
}
export type IRNode = IRSlot | IRContainer;

export const IRNodeSchema: z.ZodType<IRNode> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("slot"),
      label: z.string(),
      component: z.string().optional(),
      role: z.enum(["what", "why"]).optional(),
      span: z.number().int().min(1).max(12).optional(),
    }),
    z.object({
      kind: z.literal("container"),
      direction: z.enum(["row", "column", "grid"]),
      label: z.string().optional(),
      span: z.number().int().min(1).max(12).optional(),
      children: z.array(IRNodeSchema),
    }),
  ])
) as z.ZodType<IRNode>;

export const IngestIRSchema = z.object({
  title: z.string(),
  root: IRNodeSchema,
});
export type IngestIR = z.infer<typeof IngestIRSchema>;

// ── Semantic-label → component inference (pure, deterministic) ───────────────

const COMPONENT_HINTS: [RegExp, IngestComponent][] = [
  [/\b(time\s?series|trend|over time|line\s?chart|history|timeline)\b/i, "timeseries_chart"],
  [
    /\b(bar|column|breakdown|by (category|region|segment)|distribution|ranking|top\s?\d*)\b/i,
    "bar_chart",
  ],
  [/\b(table|list|rows|records|orders|transactions|log|directory|grid of)\b/i, "data_table"],
  [/\b(status|health|state|uptime|alert|incident|sla|availability)\b/i, "status_card"],
  [
    /\b(metric|kpi|number|count|total|revenue|sum|stat|score|rate|average|avg|card)\b/i,
    "metric_card",
  ],
  [/\b(chart|graph|plot)\b/i, "bar_chart"],
];

/** Infer the best built-in component for a semantic label. Defaults to metric_card. */
export function inferComponent(label: string): IngestComponent {
  for (const [re, component] of COMPONENT_HINTS) if (re.test(label)) return component;
  return "metric_card";
}

// ── Figma REST node tree → IR (layout-first, deterministic) ──────────────────
// Auto-layout frames map directly onto container nodes; names become semantic
// labels. A node is a SLOT (leaf widget) when it has no children or its name
// signals a widget; otherwise it's a container. This is the highest-fidelity
// path — no vision, no model.

interface FigmaNode {
  name?: string;
  type?: string;
  layoutMode?: string;
  characters?: string;
  absoluteBoundingBox?: { width?: number; height?: number };
  children?: FigmaNode[];
}

const WIDGET_NAME =
  /\b(chart|graph|plot|table|list|metric|kpi|card|status|number|stat|tile|widget|gauge)\b/i;

function figmaLabel(node: FigmaNode): string {
  const raw = (node.characters ?? node.name ?? "").trim();
  return raw.length > 0 ? raw : "Untitled";
}

function figmaDirection(node: FigmaNode): "row" | "column" | "grid" {
  if (node.layoutMode === "HORIZONTAL") return "row";
  if (node.layoutMode === "VERTICAL") return "column";
  return "grid";
}

function spanFromWidth(node: FigmaNode, parentWidth: number | undefined): number | undefined {
  const w = node.absoluteBoundingBox?.width;
  if (!w || !parentWidth || parentWidth <= 0) return undefined;
  return Math.min(12, Math.max(1, Math.round((w / parentWidth) * 12)));
}

function figmaConvert(node: FigmaNode, parentWidth: number | undefined): IRNode {
  const children = node.children ?? [];
  const hasChildren = children.length > 0;
  const hasAutoLayout = node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL";
  const looksLikeWidget = WIDGET_NAME.test(node.name ?? "");
  const allChildrenLeaf =
    hasChildren && children.every((c) => !c.children || c.children.length === 0);
  const span = spanFromWidth(node, parentWidth);
  const asSlot = (): IRNode => {
    const label = figmaLabel(node);
    return {
      kind: "slot",
      label,
      component: inferComponent(label),
      ...(span !== undefined && { span }),
    };
  };

  // An auto-layout frame is ALWAYS structural — a container — even if its name
  // reads like a widget ("KPI Row"). Otherwise: no children, or a widget-named
  // frame, or a small all-leaf group (a metric card = label + value + icon) is a
  // slot; anything else is a nesting container.
  if (hasAutoLayout) {
    // fall through to container
  } else if (!hasChildren || looksLikeWidget || (allChildrenLeaf && children.length <= 3)) {
    return asSlot();
  }

  const width = node.absoluteBoundingBox?.width;
  return {
    kind: "container",
    direction: figmaDirection(node),
    ...(node.name && { label: node.name }),
    ...(span !== undefined && { span }),
    children: children.map((c) => figmaConvert(c, width)),
  };
}

/** Accepts a Figma file response, a nodes response, or a bare node. */
export function figmaToIR(doc: unknown): IngestIR {
  const d = doc as {
    name?: string;
    document?: FigmaNode;
    nodes?: Record<string, { document?: FigmaNode }>;
  } & FigmaNode;
  let root: FigmaNode | undefined = d.document;
  if (!root && d.nodes) root = Object.values(d.nodes)[0]?.document;
  if (!root) root = d as FigmaNode;
  // Descend past wrapper nodes (DOCUMENT/CANVAS) with a single child frame.
  while ((root.type === "DOCUMENT" || root.type === "CANVAS") && root.children?.length === 1) {
    root = root.children[0];
  }
  const title = (d.name ?? root.name ?? "Imported design").trim() || "Imported design";
  const ir = figmaConvert(root, root.absoluteBoundingBox?.width);
  // The blueprint root must be a container; wrap a bare slot.
  const rootNode: IRNode =
    ir.kind === "container" ? ir : { kind: "container", direction: "grid", children: [ir] };
  return { title, root: rootNode };
}

// ── Text (PRD / prompt) → IR heuristic (offline fallback + screenshot sketch) ──
// Headings start a labeled column; bullets/sentences become slots under it.

const HEADING = /^(#{1,6}\s+|\d+[.)]\s+)?(.+?):?\s*$/;
const BULLET = /^\s*([-*•]|\d+[.)])\s+(.+?)\s*$/;

export function heuristicTextToIR(text: string, fallbackTitle: string): IngestIR {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const sections: IRContainer[] = [];
  let current: IRContainer | undefined;
  let title = fallbackTitle;

  const pushSlot = (label: string) => {
    if (!current) {
      current = { kind: "container", direction: "column", label: "Overview", children: [] };
      sections.push(current);
    }
    if (current.children.length < 8) {
      current.children.push({
        kind: "slot",
        label: label.slice(0, 80),
        component: inferComponent(label),
      });
    }
  };

  for (const line of lines) {
    const bullet = BULLET.exec(line);
    if (bullet) {
      pushSlot(bullet[2]);
      continue;
    }
    const isHeading = /^#{1,6}\s+/.test(line) || (line.length < 48 && !/[.!?]$/.test(line));
    if (isHeading) {
      const label = HEADING.exec(line)?.[2]?.trim() ?? line;
      if (sections.length === 0 && current === undefined) title = label;
      current = { kind: "container", direction: "column", label, children: [] };
      sections.push(current);
    } else {
      // A prose sentence → one slot labeled by its leading clause.
      pushSlot(line.split(/[.,;]/)[0]);
    }
    if (sections.length >= 6) break;
  }

  if (sections.length === 0) pushSlot(fallbackTitle);
  return {
    title,
    root: {
      kind: "container",
      direction: "grid",
      children: sections.filter((s) => s.children.length > 0),
    },
  };
}
