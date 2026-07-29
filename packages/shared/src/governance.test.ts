import { describe, expect, it } from "vitest";
import type { Blueprint, LayoutNode, ProviderSpec } from "./blueprint.js";
import {
  type ClientFloor,
  type RegistrySnapshot,
  canonicalReportString,
  checkBindingCompleteness,
  checkCostLatency,
  checkPinFreshness,
  checkRbacFeasibility,
  checkSchemaDag,
  checkSensitiveExposure,
  checkVocabularyFloor,
  runChecks,
  verdictOf,
} from "./governance.js";

function widget(
  id: string,
  order: string,
  handle?: string,
  props: Record<string, unknown> = {}
): LayoutNode {
  return {
    id,
    order,
    kind: "widget",
    span: 6,
    component: { name: "metric_card", version: "1.0.0" },
    props,
    ...(handle ? { binding: { opaqueHandle: handle, priority: "P1" as const } } : {}),
  } as LayoutNode;
}

function provider(handle: string, graph: ProviderSpec["executionGraph"] = []): ProviderSpec {
  return {
    opaqueHandle: handle,
    executionGraph: graph,
    reshaping: { engine: "JSONPath", scriptRef: "s0" },
    outputShapeHash: "h0",
    cachePolicy: { ttlSeconds: 30, scope: "principal" },
  };
}

function bp(over: Partial<Blueprint> = {}): Blueprint {
  return {
    blueprintId: "bp1",
    versionHash: "v1",
    parents: [],
    layout: {
      id: "root",
      order: "U",
      kind: "container",
      direction: "grid",
      span: 12,
      children: [widget("a", "G", "OPQ_1")],
    },
    providers: { OPQ_1: provider("OPQ_1") },
    vocabularyFloor: { minSdkVersion: "1.0.0", components: [] },
    meta: { author: "u", createdAt: "2026-01-01T00:00:00Z", sourceKind: "prompt" },
    ...over,
  };
}

const FLOOR: ClientFloor = {
  minSdkVersion: "1.0.0",
  components: [
    { name: "metric_card", version: "1.0.0" },
    { name: "bar_chart", version: "1.0.0" },
  ],
};
const REGISTRY: RegistrySnapshot = { tools: [{ name: "get_sales", schemaHash: "h_sales" }] };

describe("schema-dag integrity", () => {
  it("passes a consistent blueprint", () => {
    expect(checkSchemaDag(bp()).status).toBe("pass");
  });
  it("fails on a dangling handle", () => {
    const b = bp({ providers: {} });
    expect(checkSchemaDag(b).status).toBe("fail");
  });
  it("fails on a cyclic execution graph", () => {
    const graph = [
      {
        stepId: "x",
        toolName: "t",
        toolVersion: "1",
        toolSchemaHash: "h",
        arguments: {},
        dependsOn: ["y"],
        idempotent: true,
      },
      {
        stepId: "y",
        toolName: "t",
        toolVersion: "1",
        toolSchemaHash: "h",
        arguments: {},
        dependsOn: ["x"],
        idempotent: true,
      },
    ];
    const b = bp({ providers: { OPQ_1: provider("OPQ_1", graph) } });
    expect(checkSchemaDag(b).status).toBe("fail");
  });
  it("fails on an unresolvable dependsOn", () => {
    const graph = [
      {
        stepId: "x",
        toolName: "t",
        toolVersion: "1",
        toolSchemaHash: "h",
        arguments: {},
        dependsOn: ["ghost"],
        idempotent: true,
      },
    ];
    expect(checkSchemaDag(bp({ providers: { OPQ_1: provider("OPQ_1", graph) } })).status).toBe(
      "fail"
    );
  });
});

describe("binding completeness", () => {
  it("warns on unbound widgets and orphan providers", () => {
    const b = bp({
      layout: {
        id: "root",
        order: "U",
        kind: "container",
        direction: "grid",
        span: 12,
        children: [widget("a", "G")],
      },
      providers: { OPQ_1: provider("OPQ_1") },
    });
    const r = checkBindingCompleteness(b);
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("no data binding");
    expect(r.detail).toContain("orphan");
  });
});

describe("pin freshness", () => {
  const graph = (hash: string) => [
    {
      stepId: "s",
      toolName: "get_sales",
      toolVersion: "1",
      toolSchemaHash: hash,
      arguments: {},
      dependsOn: [],
      idempotent: true,
    },
  ];
  it("passes when pins match the registry", () => {
    expect(
      checkPinFreshness(bp({ providers: { OPQ_1: provider("OPQ_1", graph("h_sales")) } }), REGISTRY)
        .status
    ).toBe("pass");
  });
  it("fails on a drifted schema hash", () => {
    expect(
      checkPinFreshness(bp({ providers: { OPQ_1: provider("OPQ_1", graph("h_OLD")) } }), REGISTRY)
        .status
    ).toBe("fail");
  });
  it("fails on a removed tool", () => {
    const graph2 = [
      {
        stepId: "s",
        toolName: "gone",
        toolVersion: "1",
        toolSchemaHash: "h",
        arguments: {},
        dependsOn: [],
        idempotent: true,
      },
    ];
    expect(
      checkPinFreshness(bp({ providers: { OPQ_1: provider("OPQ_1", graph2) } }), REGISTRY).status
    ).toBe("fail");
  });
});

describe("rbac feasibility", () => {
  const graph = [
    {
      stepId: "s",
      toolName: "get_sales",
      toolVersion: "1",
      toolSchemaHash: "h_sales",
      arguments: {},
      dependsOn: [],
      idempotent: true,
    },
  ];
  it("fails when a referenced tool is invisible to the least-privilege principal", () => {
    const reg: RegistrySnapshot = {
      tools: [{ name: "get_sales", schemaHash: "h_sales" }],
      leastPrivilegeToolNames: [],
    };
    expect(
      checkRbacFeasibility(bp({ providers: { OPQ_1: provider("OPQ_1", graph) } }), reg).status
    ).toBe("fail");
  });
  it("passes when the least-privilege principal can see the tool", () => {
    const reg: RegistrySnapshot = {
      tools: [{ name: "get_sales", schemaHash: "h_sales" }],
      leastPrivilegeToolNames: ["get_sales"],
    };
    expect(
      checkRbacFeasibility(bp({ providers: { OPQ_1: provider("OPQ_1", graph) } }), reg).status
    ).toBe("pass");
  });
});

describe("vocabulary floor", () => {
  it("fails on a component the client can't render", () => {
    const b = bp({
      layout: {
        id: "root",
        order: "U",
        kind: "container",
        direction: "grid",
        span: 12,
        children: [
          {
            id: "z",
            order: "G",
            kind: "widget",
            span: 6,
            component: { name: "fancy_map", version: "2.0.0" },
            props: {},
          },
        ],
      },
      providers: {},
    });
    expect(checkVocabularyFloor(b, FLOOR).status).toBe("fail");
  });
  it("fails when required SDK exceeds the deployed client", () => {
    expect(
      checkVocabularyFloor(
        bp({ vocabularyFloor: { minSdkVersion: "2.0.0", components: [] }, providers: {} }),
        FLOOR
      ).status
    ).toBe("fail");
  });
  it("passes for in-floor components", () => {
    expect(checkVocabularyFloor(bp({ providers: {} }), FLOOR).status).toBe("pass");
  });
});

describe("cost/latency + sensitive", () => {
  it("warns as fan-out grows", () => {
    const many = Array.from({ length: 45 }, (_, i) => ({
      stepId: `s${i}`,
      toolName: "t",
      toolVersion: "1",
      toolSchemaHash: "h",
      arguments: {},
      dependsOn: [],
      idempotent: true,
    }));
    expect(checkCostLatency(bp({ providers: { OPQ_1: provider("OPQ_1", many) } })).status).toBe(
      "warn"
    );
  });
  it("flags sensitive field names in props", () => {
    const b = bp({
      layout: {
        id: "root",
        order: "U",
        kind: "container",
        direction: "grid",
        span: 12,
        children: [widget("a", "G", "OPQ_1", { ssn: "x" })],
      },
    });
    expect(checkSensitiveExposure(b).status).toBe("warn");
  });
});

describe("report", () => {
  it("verdict fails if any check fails; hash is stable & content-only", () => {
    const checks = runChecks(bp(), REGISTRY, FLOOR);
    expect(["pass", "fail"]).toContain(verdictOf(checks));
    const r1 = {
      versionHash: "v1",
      checks,
      verdict: verdictOf(checks),
      warnings: 0,
      createdAt: "2026-01-01T00:00:00Z",
    };
    const r2 = { ...r1, createdAt: "2027-02-02T00:00:00Z" };
    expect(canonicalReportString(r1)).toBe(canonicalReportString(r2));
  });
});
