import { describe, expect, it } from "vitest";
import { RefinePlanSchema } from "./refine.js";

// The materialization of an edit intent into loom-ui Operations is `apps/server/app/authoring/refine.ts`
// (tested beside it, `refine.test.ts`). This module owns only the schema the model is held to.
describe("RefinePlanSchema", () => {
  it("accepts every edit intent the model may emit", () => {
    const plan = {
      summary: "tidy",
      edits: [
        { op: "add", parent: "root", component: "metric_card", title: "Revenue", span: 6 },
        { op: "addContainer", parent: "root", direction: "row" },
        { op: "remove", node: "a" },
        { op: "setTitle", node: "a", title: "Renamed" },
        { op: "move", node: "a", parent: "c1" },
      ],
    };
    expect(RefinePlanSchema.safeParse(plan).success).toBe(true);
  });

  it("rejects an unknown op and an out-of-range span", () => {
    expect(
      RefinePlanSchema.safeParse({ summary: "", edits: [{ op: "nuke", node: "a" }] }).success
    ).toBe(false);
    expect(
      RefinePlanSchema.safeParse({
        summary: "",
        edits: [{ op: "add", parent: "root", component: "x", span: 13 }],
      }).success
    ).toBe(false);
  });
});
