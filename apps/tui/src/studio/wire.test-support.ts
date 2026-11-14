import type { ExperienceWire, HydrateRequest, HydrationResponse } from "@genui/shared";
import type { Widget } from "@loomwork/blueprint-runtime";

// A served Experience wire for tests, written the way the server compiles one: a 12-col root
// grid of placed widgets bound to `values.<handle>`.

export interface WidgetSpec {
  id: string;
  title?: string;
  kind?: string;
  handle?: string;
  props?: Record<string, unknown>;
  column?: number;
  row?: number;
  span?: number;
  rowSpan?: number;
  priority?: "P0" | "P1" | "P2";
}

export function widgetOf(s: WidgetSpec): Widget {
  return {
    _tag: "Widget",
    id: s.id,
    kind: s.kind ?? "Kpi",
    ...(s.title !== undefined && { title: s.title }),
    props: s.props ?? {},
    ...(s.handle !== undefined && {
      binding: { projectionId: "hydration", path: `values.${s.handle}` },
    }),
  };
}

export function testWire(specs: WidgetSpec[], versionHash = "v1"): ExperienceWire {
  return {
    blueprint: {
      _tag: "Blueprint",
      id: "bp",
      title: "Ops",
      projections: [],
      layout: {
        type: "grid",
        columns: 12,
        children: specs.map((s, i) => ({
          span: s.span ?? 4,
          column: s.column ?? 1 + ((i * 4) % 12),
          row: s.row ?? 1 + Math.floor((i * 4) / 12) * 2,
          ...(s.rowSpan !== undefined && { rowSpan: s.rowSpan }),
          node: widgetOf(s),
        })),
      },
    },
    inventory: {
      experienceId: "bp",
      versionHash,
      handles: specs
        .filter((s) => s.handle !== undefined)
        .map((s) => ({
          handle: s.handle as string,
          priority: s.priority ?? "P0",
          params: [],
          revision: "1",
        })),
    },
    dashboard: { title: "Ops" },
  };
}

type Result = HydrationResponse["results"][number];

/** A hydrate transport answering each handle from `answers` (`undefined` ⇒ ERROR). */
export function transportOf(
  answers: Record<string, Partial<Result> & { status: Result["status"] }>
): (req: HydrateRequest) => Promise<HydrationResponse> {
  return async (req) => ({
    batchId: req.batchId,
    results: req.requests.map((r) => ({
      componentId: r.componentId,
      opaqueHandle: r.opaqueHandle,
      ...(answers[r.opaqueHandle] ?? { status: "ERROR" as const }),
    })),
  });
}

export const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));
