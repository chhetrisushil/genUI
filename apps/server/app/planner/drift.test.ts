import { replay } from "@loom-ui/core";
import { executeProvider } from "@loom-ui/hydration";
import { reviseForDrift } from "@loom-ui/planner";
import { describe, expect, it } from "vitest";
import { offlineTools } from "../../test/fixtures";
import { catalogFor } from "../experience/catalog";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { namedReshapers } from "../experience/reshapers";
import { scripts } from "../wiring";
import { capabilitiesFromTools } from "./context";
import { offlinePlanner, recordingContext } from "./testing.test-support";

// genUI's Named reshapers are total (B5: any raw input yields a contract-valid value), so output
// drift on the head comes from a QuickJS script whose output no longer satisfies the widget's
// kind. The corpus `wrong-shape-reshape`/`partial-drop` case: a metric_card whose script returns
// "bars" — a KpiValue needs `value: number`, so the reshaped value fails the Kpi contract.
const WRONG_SHAPE =
  '(() => ({ type: "bars", unit: "USD", bars: [ { label: "Gross", value: input.gross_cents / 100 } ] }))()';

describe("output drift on the head repairs through GenuiPlanner.revise", () => {
  it("authors a proven QuickJS script and remaps the provider inside one prompt op", async () => {
    const { planner, fx } = offlinePlanner();
    const row = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const manifest = {
      nodes: row.manifest.nodes.map((n) =>
        n.componentId === "revenue_summary" ? { ...n, reshape: { script: WRONG_SHAPE } } : n
      ),
    };
    const conv = artifactsToExperience({
      dashboardId: "dash_1",
      ownerId: "alice",
      layout: row.layout,
      manifest,
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    });
    // A drift-carrying script is still a REPLAYING conversion (drift is a runtime property, not a
    // conversion error) — but never seal an absent experience: fail loudly if the fixture regresses.
    if (conv.experience === undefined || blockingFindings(conv.findings).length > 0)
      throw new Error(`fixture "offline-plan" did not convert: ${JSON.stringify(conv.findings)}`);
    for (const [, src] of conv.scripts) await scripts.put(new TextEncoder().encode(src));
    const exp = conv.experience;
    const handle = row.manifest.nodes.find(
      (n) => n.componentId === "revenue_summary"
    )!.outputHandle;
    const outcome = await executeProvider(exp.providers[handle], {
      invoker: fx,
      kinds: ["Kpi"],
      reshapers: namedReshapers,
      captureSample: true,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.drift).toEqual([
      expect.objectContaining({ kind: "output", handle, contractKind: "Kpi" }),
    ]);
    expect(outcome.drift[0].observedSample).toBeDefined();
    const res = await reviseForDrift(
      planner,
      {
        experience: exp,
        drift: outcome.drift,
        catalog: catalogFor("alice"),
        capabilities: capabilitiesFromTools(offlineTools()),
        context: {
          dashboardId: "dash_1",
          ownerId: "alice",
          nowIso: "2026-01-15T00:00:00.000Z",
          fields: conv.fields,
          scripts: Object.fromEntries(conv.scripts),
          // Interim per-handle sample channel (until loom-ui G8): each handle's OWN record's sample —
          // `driftCapabilities` sets `sampleOutput` per TOOL, which cannot say whose output it is.
          observedSamples: Object.fromEntries(
            outcome.drift.map((d) => [d.handle, d.observedSample])
          ),
        },
      },
      recordingContext()
    );
    expect(res.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(res.ops).toHaveLength(1);
    const materialized = (
      res.ops[0] as {
        materialized: {
          type: string;
          handle?: string;
          spec?: { reshaping: { scriptRef: string } };
        }[];
      }
    ).materialized;
    expect(materialized).toEqual([expect.objectContaining({ type: "remapProvider", handle })]);
    // The new script is stored where the sandbox reads it, and it now yields a valid Kpi.
    const after = replay(exp, res.ops);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    const again = await executeProvider(after.value.providers[handle], {
      invoker: fx,
      kinds: ["Kpi"],
      reshapers: namedReshapers,
    });
    expect(again.ok).toBe(true);
  });
});
