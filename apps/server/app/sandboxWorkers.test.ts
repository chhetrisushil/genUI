import { EffectRuntime } from "@loomwork/effect-runtime";
import type { EffectContext } from "@loomwork/effect-runtime";
import { SANDBOX_TOOL_ID, registerSandboxEval } from "@loomwork/plugin-sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { SANDBOX_LIMITS, SANDBOX_WORKERS, scripts } from "./wiring";

// The production sandbox wiring, exercised for real (loom ADR 0089).
//
// Worth its own test because the failure mode is environmental rather than
// logical: the worker entry is COMPILED OUTPUT, resolved next to loom's pool
// module, and genUI reaches loom through a pnpm `link:` to a sibling checkout.
// If that resolution ever breaks — an unbuilt plugin, a changed layout — nothing
// in the unit suites would notice, and the symptom in production is every
// script-reshaped widget failing at once.

const opened: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((e) => e.close()));
});

const ctx: EffectContext = {
  executionId: "e-1",
  stepId: "reshape#0",
  workflowId: "w-1",
  attempt: 1,
  emit: () => {},
};

/** Register exactly as config.ts does, so this tests the shipped wiring. */
function bootAsProduction(count = SANDBOX_WORKERS) {
  const effects = new EffectRuntime();
  const effect = registerSandboxEval(effects, scripts, {
    limits: SANDBOX_LIMITS,
    workers: { count },
  });
  opened.push(effect);
  return { effects, effect };
}

describe("sandbox worker pool — production wiring", () => {
  it("defaults to at least one worker, leaving a core for the event loop", () => {
    // 0 is a supported escape hatch (GENUI_SANDBOX_WORKERS=0) but must not be
    // what an unconfigured deployment gets.
    expect(SANDBOX_WORKERS).toBeGreaterThanOrEqual(1);
    expect(SANDBOX_WORKERS).toBeLessThanOrEqual(4);
  });

  it("resolves loom's compiled worker entry and reshapes through it", async () => {
    const { effects, effect } = bootAsProduction();
    await effect.warm(); // the boot path in main.ts — must not throw

    const ref = await scripts.put(
      new TextEncoder().encode(
        '(() => ({ type: "bars", unit: "USD", bars: input.rows.map((r) => ({ label: r.region, value: Math.round(r.gross_cents) / 100 })) }))()'
      )
    );
    const out = await effects.execute(
      SANDBOX_TOOL_ID,
      {
        scriptRef: ref,
        input: { rows: [{ region: "EMEA", gross_cents: 123_456 }] },
      },
      ctx
    );

    expect(out).toEqual({
      type: "bars",
      unit: "USD",
      bars: [{ label: "EMEA", value: 1234.56 }],
    });
  });

  it("runs the real SANDBOX_LIMITS without tripping them on an ordinary reshape", async () => {
    // The limits and the pool's kill deadline are coupled (see SANDBOX_LIMITS):
    // a table near the output ceiling takes a few hundred ms to build, and must
    // not read as a runaway. 5k rows is a realistic wide widget, well inside it.
    const { effects, effect } = bootAsProduction();
    await effect.warm();
    const ref = await scripts.put(
      new TextEncoder().encode(
        '(() => ({ type: "table", columns: ["SKU", "Revenue"], rows: input.rows.map((r) => [r.sku, Math.round(r.cents) / 100]) }))()'
      )
    );
    const rows = Array.from({ length: 5_000 }, (_, i) => ({ sku: `SKU-${i}`, cents: i * 137 }));

    const out = (await effects.execute(
      SANDBOX_TOOL_ID,
      { scriptRef: ref, input: { rows } },
      ctx
    )) as {
      rows: unknown[];
    };
    expect(out.rows).toHaveLength(5_000);
  });

  it("still works with the escape hatch set (GENUI_SANDBOX_WORKERS=0)", async () => {
    // In-process is the documented fallback; it must stay a working path rather
    // than a config value nobody has run since the pool landed.
    const { effects } = bootAsProduction(0);
    const ref = await scripts.put(new TextEncoder().encode("(() => 1 + 1)()"));
    await expect(effects.execute(SANDBOX_TOOL_ID, { scriptRef: ref }, ctx)).resolves.toBe(2);
  });
});
