import { type EffectRuntime, ToolEffect } from "@loomwork/effect-runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DOMAIN_TOOL_RAW, offlineComposeEffects } from "../../../test/fixtures";
import { buildHarness, fakeMcpInvoke, runFlow } from "../../../test/loomHarness";
import { registerUserWidget, unregisterUserWidget } from "../../compose/catalogue";
import { RemapComponentFlow } from "./flow";
import type { RemapInput, RemapOutput } from "./flow";

// Integration test for remap-component. The built-in fast path (a covered
// tool→widget) reshapes inline with NO LLM call — so registering ONLY the faked
// mcp.invoke (no LLM effect) and still succeeding proves the fast path is taken.

describe("remap-component — built-in reshaper fast path", () => {
  it("samples the tool and reshapes inline with no LLM (built-in covers it)", async () => {
    const h = buildHarness({
      flows: [RemapComponentFlow],
      registerEffects: fakeMcpInvoke(DOMAIN_TOOL_RAW), // no LLM/sandbox registered
    });
    const input: RemapInput = {
      tool: "sales.top_products",
      componentType: "data_table",
      expectedSchemaHash: "hash-sales.top_products",
      userId: "u_alice",
      args: { from: "$now-30d", to: "$now", limit: 8 },
    };
    const { output } = await runFlow<RemapOutput>(h, RemapComponentFlow, input);

    expect(output.ok).toBe(true);
    expect(output.data?.type).toBe("table");
    expect(output.reshapeScript).toBeUndefined(); // omitted = built-in path (no LLM)
  });

  it("fails cleanly (ok=false) when the tool sample errors", async () => {
    const h = buildHarness({
      flows: [RemapComponentFlow],
      registerEffects: fakeMcpInvoke(DOMAIN_TOOL_RAW),
    });
    const input: RemapInput = {
      tool: "nonexistent.tool",
      componentType: "data_table",
      expectedSchemaHash: "h",
      userId: "u_alice",
      args: {},
    };
    const { output } = await runFlow<RemapOutput>(h, RemapComponentFlow, input);
    expect(output.ok).toBe(false);
    expect(output.error).toMatch(/no fake mcp output|nonexistent/);
  });
});

// A user-registered component's data contract is owner-scoped: the remap flow must
// resolve its required shape against the OWNER's catalogue, not built-ins only.
describe("remap-component — owner-scoped user component contract", () => {
  const OWNER = "alice";

  beforeAll(() => {
    // A custom component that consumes a "metric" (like a built-in metric_card).
    registerUserWidget(OWNER, {
      type: "fancy_gauge",
      canonicalShape: "metric",
      shape: '{ "type": "metric", "value": number, "unit"?: string, "label"?: string }',
      goodFor: "a custom KPI gauge",
      defaultSize: { w: 4, h: 2 },
      render: { kind: "code", code: "root.textContent = data.value" },
    });
  });
  afterAll(() => unregisterUserWidget(OWNER, "fancy_gauge"));

  // sales.top_products offline-reshapes to a "table"; the owner's fancy_gauge needs
  // a "metric" — so WITH the owner context the shape gate rejects the mismatch.
  const mismatch: RemapInput = {
    tool: "sales.top_products",
    componentType: "fancy_gauge",
    expectedSchemaHash: "hash-sales.top_products",
    userId: "u_alice",
    args: { from: "$now-30d", to: "$now", limit: 8 },
  };

  it("enforces the owner's component shape (rejects a mismatched reshape)", async () => {
    const h = buildHarness({
      flows: [RemapComponentFlow],
      registerEffects: offlineComposeEffects,
    });
    const { output } = await runFlow<RemapOutput>(h, RemapComponentFlow, {
      ...mismatch,
      ownerId: OWNER,
    });
    expect(output.ok).toBe(false);
    expect(output.error).toMatch(/metric/); // the widget needs "metric", got "table"
  });

  it("without the owner context the type is unknown → the shape gate can't enforce", async () => {
    // The SAME remap without ownerId: fancy_gauge is unresolvable, so shapeName is
    // undefined and the gate is skipped — proving ownerId is what enforces the
    // user component's contract (the reason this fix was needed).
    const h = buildHarness({
      flows: [RemapComponentFlow],
      registerEffects: offlineComposeEffects,
    });
    const { output } = await runFlow<RemapOutput>(h, RemapComponentFlow, mismatch);
    expect(output.ok).toBe(true);
    expect(output.data?.type).toBe("table");
  });
});

describe("remap-component — identity", () => {
  const capture = () => {
    const seen: Record<string, unknown>[] = [];
    return {
      seen,
      register: (fx: EffectRuntime) =>
        fx.register(
          "mcp.invoke",
          new ToolEffect(async (input: unknown) => {
            const { toolName, args } = input as { toolName: string; args: Record<string, unknown> };
            seen.push(args);
            return DOMAIN_TOOL_RAW[toolName];
          })
        ),
    };
  };

  it("samples the tool as the caller (userId), not as an __user carried in args", async () => {
    const { seen, register } = capture();
    const h = buildHarness({ flows: [RemapComponentFlow], registerEffects: register });
    const { output } = await runFlow<RemapOutput>(h, RemapComponentFlow, {
      tool: "sales.top_products",
      componentType: "data_table",
      expectedSchemaHash: "hash-sales.top_products",
      args: { limit: 8, __user: "mallory" },
      userId: "u_alice",
    });
    expect(output.ok).toBe(true);
    expect(seen).toEqual([{ limit: 8, __user: "u_alice" }]);
  });

  it("refuses without the caller's identity and never calls the tool", async () => {
    const { seen, register } = capture();
    const h = buildHarness({ flows: [RemapComponentFlow], registerEffects: register });
    const { output } = await runFlow<RemapOutput>(h, RemapComponentFlow, {
      tool: "sales.top_products",
      componentType: "data_table",
      expectedSchemaHash: "hash-sales.top_products",
      args: { __user: "mallory" },
    } as unknown as RemapInput);
    expect(output.ok).toBe(false);
    expect(output.error).toMatch(/identity/);
    expect(seen).toHaveLength(0);
  });
});
