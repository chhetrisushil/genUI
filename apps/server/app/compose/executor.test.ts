import { TypedFailure } from "@loom/core";
import { EffectRuntime, ToolEffect } from "@loom/effect-runtime";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { describe, expect, it } from "vitest";
import { transientExecutor } from "./executor";

describe("transientExecutor", () => {
  it("fans a wave out through invokeTransient, at most 4 in flight, in input order", async () => {
    const fx = new EffectRuntime();
    let inFlight = 0;
    let peak = 0;
    fx.register(
      MCP_INVOKE_TOOL_ID,
      new ToolEffect(async (input: unknown) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return { echo: (input as { toolName: string }).toolName };
      })
    );
    const exec = transientExecutor(fx);
    const out = await exec.mcpMany(
      Array.from({ length: 9 }, (_, i) => ({
        toolName: `t${i}`,
        args: {},
        expectedSchemaHash: "h",
      })),
      "w0"
    );
    expect(out.map((o) => (o as { echo: string }).echo)).toEqual(
      Array.from({ length: 9 }, (_, i) => `t${i}`)
    );
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("rejects with the TypedFailure a tool raised, like fanout$ does", async () => {
    const fx = new EffectRuntime();
    fx.register(
      MCP_INVOKE_TOOL_ID,
      new ToolEffect(async () => {
        throw new TypedFailure("unknownTool", { name: "x" });
      })
    );
    await expect(
      transientExecutor(fx).mcpMany([{ toolName: "x", args: {}, expectedSchemaHash: "" }], "w0")
    ).rejects.toBeInstanceOf(TypedFailure);
  });
});
