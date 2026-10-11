import { ProviderSpec } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import { NAMED_RESHAPER_KEYS } from "../experience/reshapers";
import { toolProviderSpec } from "./hydrate";

const tool = { name: "sales.summary", schemaHash: "sha256:pin" };

describe("toolProviderSpec (what bind-to-tool writes)", () => {
  it("a built-in reshaper is a Named provider keyed <tool>|<type>, checked against the widget contract", () => {
    const spec = toolProviderSpec({
      handle: "OPQ_1",
      tool,
      componentType: "metric_card",
      args: { from: "$now-90d", to: "$now" },
    });
    expect(ProviderSpec.safeParse(spec).success).toBe(true);
    expect(spec.reshaping).toEqual({ engine: "Named", scriptRef: "sales.summary|metric_card" });
    expect(NAMED_RESHAPER_KEYS).toContain("sales.summary|metric_card");
    expect(spec.outputCheck).toBe("contract");
    expect(spec.outputShapeHash).toBe("");
    // time tokens are stored UNRESOLVED, the tool's pin is the one listed
    expect(spec.executionGraph).toEqual([
      expect.objectContaining({
        toolSchemaHash: "sha256:pin",
        arguments: { from: "$now-90d", to: "$now" },
      }),
    ]);
  });

  it("a script is a QuickJS provider naming the script's CONTENT ADDRESS, never its source", () => {
    const spec = toolProviderSpec({
      handle: "OPQ_2",
      tool,
      componentType: "bar_chart",
      args: {},
      scriptRef: "sha256:abc",
    });
    expect(ProviderSpec.safeParse(spec).success).toBe(true);
    expect(spec.reshaping).toEqual({ engine: "QuickJS", scriptRef: "sha256:abc" });
  });
});
