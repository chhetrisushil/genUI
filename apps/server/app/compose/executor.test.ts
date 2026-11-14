import { TypedFailure } from "@loomwork/core";
import { EffectRuntime, ToolEffect } from "@loomwork/effect-runtime";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import type { TransientInvoker } from "@loomwork/ui-hydration";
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

  it("on a failure: aborts in-flight calls, starts no more, rejects only after every started call settled", async () => {
    const started: string[] = [];
    const settled: string[] = [];
    const signals: AbortSignal[] = [];
    const invoker: TransientInvoker = {
      invokeTransient: async <TIn, TOut>(
        _id: string,
        input: TIn,
        opts?: { signal?: AbortSignal }
      ): Promise<TOut> => {
        const name = (input as { toolName: string }).toolName;
        started.push(name);
        if (opts?.signal) signals.push(opts.signal);
        if (name === "t0") {
          await new Promise((r) => setTimeout(r, 5));
          settled.push(name);
          throw new TypedFailure("unknownTool", { name });
        }
        // A slow call that ignores its signal: the executor must still wait for it.
        await new Promise((r) => setTimeout(r, 30));
        settled.push(name);
        return { ok: name } as TOut;
      },
    };
    const err = await transientExecutor(invoker)
      .mcpMany(
        Array.from({ length: 9 }, (_, i) => ({
          toolName: `t${i}`,
          args: {},
          expectedSchemaHash: "h",
        })),
        "w0"
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypedFailure);
    expect(started).toEqual(["t0", "t1", "t2", "t3"]);
    expect([...settled].sort()).toEqual(["t0", "t1", "t2", "t3"]);
    expect(signals).toHaveLength(4);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it("forwards the caller's signal: aborting it aborts the calls", async () => {
    const outer = new AbortController();
    let seen: AbortSignal | undefined;
    const invoker: TransientInvoker = {
      invokeTransient: async <TIn, TOut>(
        _id: string,
        _input: TIn,
        opts?: { signal?: AbortSignal }
      ): Promise<TOut> => {
        seen = opts?.signal;
        return {} as TOut;
      },
    };
    await transientExecutor(invoker, { signal: outer.signal }).mcpMany(
      [{ toolName: "a", args: {}, expectedSchemaHash: "" }],
      "w0"
    );
    expect(seen?.aborted).toBe(false);
    outer.abort();
    expect(seen?.aborted).toBe(true);
  });
});
