import { describe, expect, it } from "vitest";
import {
  CRITERIA,
  type JudgeWire,
  describeWire,
  judgeDashboard,
  judgePrompt,
  scoreVerdict,
} from "./judge";

// The judge is a model grading a model, so the only parts that can be pinned
// down are the ones around it: what it is shown, and how its reply becomes a
// number. Both are here; neither needs a token.

const layout: JudgeWire = {
  title: "Revenue overview",
  widgets: [
    { type: "timeseries_chart", title: "Revenue — daily", role: "what" },
    { type: "note", title: "Caveat", role: "why" },
  ],
};

const allYes = Object.fromEntries(CRITERIA.map((c) => [c.id, "yes" as const]));

describe("describeWire", () => {
  // A judge shown the raw tree comments on grid coordinates instead of
  // reading the titles. It sees what a reader would see.
  it("shows titles and types, not handles or geometry", () => {
    const text = describeWire(layout);
    expect(text).toContain("Revenue — daily");
    expect(text).toContain("timeseries_chart");
    expect(text).not.toContain("OPQ_001");
    expect(text).not.toContain("position");
  });

  it("names every widget, static ones included", () => {
    expect(describeWire(layout)).toContain("Caveat");
    expect(describeWire(layout)).toMatch(/Widgets \(2\)/);
  });
});

describe("judgePrompt", () => {
  it("carries the request, the dashboard and every criterion", () => {
    const p = judgePrompt("Why did revenue drop?", layout);
    expect(p).toContain("Why did revenue drop?");
    expect(p).toContain("Revenue — daily");
    for (const c of CRITERIA) expect(p).toContain(c.id);
  });
});

describe("scoreVerdict", () => {
  it("scores a perfect verdict at 1", () => {
    expect(scoreVerdict({ scores: allYes, note: "" }).score).toBe(1);
  });

  it("gives partial credit for 'partly'", () => {
    const scores = { ...allYes, [CRITERIA[0].id]: "partly" as const };
    expect(scoreVerdict({ scores, note: "" }).score).toBeCloseTo(
      (CRITERIA.length - 0.5) / CRITERIA.length
    );
  });

  // Scoring only what came back would reward a judge for answering less, and
  // would let the mean drift upward as replies got lazier.
  it("counts a criterion the judge skipped as zero", () => {
    const half = Object.fromEntries(CRITERIA.slice(0, 2).map((c) => [c.id, "yes" as const]));
    expect(scoreVerdict({ scores: half, note: "" }).score).toBe(2 / CRITERIA.length);
  });

  it("ignores a criterion the judge invented", () => {
    const extra = { ...allYes, madeUp: "yes" as const };
    expect(scoreVerdict({ scores: extra, note: "" }).score).toBe(1);
  });
});

describe("judgeDashboard", () => {
  const judge = (reply: string) => judgeDashboard(async () => reply, "Show me revenue", layout);

  it("reads a well-formed verdict", async () => {
    const r = await judge(JSON.stringify({ scores: allYes, note: "solid" }));
    expect(r).toEqual({ score: 1, note: "solid" });
  });

  it("finds the JSON inside prose or a code fence", async () => {
    const r = await judge(
      `Here is my assessment:\n\`\`\`json\n${JSON.stringify({ scores: allYes, note: "ok" })}\n\`\`\``
    );
    expect(r?.score).toBe(1);
  });

  // A missing score is honest. A default one would quietly move the mean, and
  // the mean is the entire signal.
  it("returns nothing rather than a default when the reply is unusable", async () => {
    expect(await judge("I would rather not.")).toBeUndefined();
    expect(await judge("{ not json at all ")).toBeUndefined();
    expect(await judge(JSON.stringify({ note: "no scores field" }))).toBeUndefined();
    expect(await judge(JSON.stringify({ scores: { answers: "maybe" }, note: "" }))).toBeUndefined();
  });

  it("returns nothing when the model call throws", async () => {
    const r = await judgeDashboard(
      async () => {
        throw new Error("429");
      },
      "Show me revenue",
      layout
    );
    expect(r).toBeUndefined();
  });
});
