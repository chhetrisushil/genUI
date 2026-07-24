import { describe, expect, it } from "vitest";
import { DOMAIN_TOOL_RAW } from "../../../test/fixtures";
import { buildHarness, fakeMcpInvoke, runFlow } from "../../../test/loomHarness";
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
      args: {},
    };
    const { output } = await runFlow<RemapOutput>(h, RemapComponentFlow, input);
    expect(output.ok).toBe(false);
    expect(output.error).toMatch(/no fake mcp output|nonexistent/);
  });
});
