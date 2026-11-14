import type {
  ContainerNode,
  Experience,
  ExperienceNode,
  MCPToolNode,
  ProviderSpec,
  SemanticNode,
} from "@loomwork/ui-core";

// Fixture builders for the Experience-typed pure functions (6.2 / A4a). Literal objects: these
// functions never seal or validate, so a fixture needs only the shape.

export const text = (key: string, fallback: string): { key: string; fallback: string } => ({
  key,
  fallback,
});
/** A bare string, in the Experience's spelling: key = text. */
export const bare = (s: string): { key: string; fallback: string } => ({ key: s, fallback: s });

export function sem(
  id: string,
  order: string,
  o: {
    label?: { key: string; fallback: string };
    props?: Record<string, unknown>;
    handle?: string;
    type?: string;
    typeVersion?: string;
  } = {}
): SemanticNode {
  return {
    id,
    order,
    kind: "semantic",
    type: o.type ?? "Metric",
    typeVersion: o.typeVersion ?? "1.0.0",
    span: 6,
    props: o.props ?? {},
    ...(o.label !== undefined && { label: o.label }),
    ...(o.handle !== undefined && { binding: { handle: o.handle, priority: "P1" as const } }),
  };
}

export function cont(
  id: string,
  order: string,
  children: ExperienceNode[],
  extra: Partial<ContainerNode> = {}
): ContainerNode {
  return { id, order, kind: "container", direction: "grid", span: 12, children, ...extra };
}

export function step(
  stepId: string,
  toolName = "get_sales",
  toolSchemaHash = "h_sales",
  dependsOn: string[] = [],
  args: Record<string, unknown> = {}
): MCPToolNode {
  return {
    stepId,
    toolName,
    toolVersion: "1",
    toolSchemaHash,
    arguments: args,
    dependsOn,
    idempotent: true,
  };
}

export function prov(handle: string, graph: MCPToolNode[] = []): ProviderSpec {
  return {
    handle,
    executionGraph: graph,
    reshaping: { engine: "JSONPath", scriptRef: "" },
    outputShapeHash: "h0",
    cachePolicy: { ttlSeconds: 30, scope: "principal" },
  };
}

export function experience(over: Partial<Experience> = {}): Experience {
  return {
    experienceId: "exp1",
    versionHash: "sha256:v1",
    parents: [],
    intent: { objective: "Fixture", source: "user" },
    root: cont("root", "U", [sem("a", "G", { handle: "OPQ_1" })]),
    providers: { OPQ_1: prov("OPQ_1") },
    vocabularyFloor: { types: [] },
    meta: { author: "u", createdAt: "2026-01-01T00:00:00Z", sourceKind: "prompt" },
    ...over,
  };
}

/** An Experience whose root holds one node per entry of `titles`/`props`. */
export function withProps(...props: Record<string, unknown>[]): Experience {
  return experience({
    root: cont(
      "root",
      "U",
      props.map((p, i) => sem(`w${i}`, "G", { props: p }))
    ),
    providers: {},
  });
}

/** A tree of semantic nodes, each titled by its label. */
export function titled(...titles: ({ key: string; fallback: string } | string)[]): ExperienceNode {
  return cont(
    "root",
    "U",
    titles.map((t, i) => sem(`w${i}`, "G", { label: typeof t === "string" ? bare(t) : t }))
  );
}
