#!/usr/bin/env tsx
import * as fs from "node:fs";
import * as path from "node:path";
import type { GenerateResponse } from "@genui/shared";
import type { GenerationOutcome } from "../app/compose/outcome";
import { judgeDashboard } from "../app/eval/judge";
import { EVAL_PROMPTS } from "../app/eval/prompts";
import {
  DEFAULT_THRESHOLDS,
  type EvalReport,
  type EvalSample,
  buildReport,
  compareReports,
  formatReport,
} from "../app/eval/report";
import { flattenWidgets, typeOf } from "../app/experience/blueprintWidgets";
import { GeminiJsonProvider } from "../app/llm/provider";
import { getGenerationOutcome } from "../app/store/generationOutcomes";
import { type ApiClient, apiClient, login, startTestServer } from "../test/server";

// ── Axis B: is the MODEL any good? ───────────────────────────────────────────
//
// The hermetic suite proves the pipeline holds for any plan. This measures the
// other half — whether the live model produces good ones — and the two must
// never be run together. This one is non-deterministic, costs real money and
// real quota, and can go red because a provider had a bad minute, so it is a
// SCHEDULED job that reports, not a gate on anybody's pull request.
//
//   pnpm --filter @genui/server eval                      # first run, records a baseline
//   pnpm --filter @genui/server eval -- --baseline r.json # compare against it
//   pnpm --filter @genui/server eval -- --judge --samples 3
//
// Budget: `prompts × samples` generations, doubled with --judge. The free tier
// is 20 calls/day per model, so the default (6 × 1, no judge) is one run a day
// with room to spare. Exceeding quota does NOT fail loudly — the provider
// degrades to the canned offline plan — so the runner refuses to report a run
// whose generations came back offline (see `assertLive`).

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const SAMPLES = Math.max(1, Number(opt("--samples", "1")));
const JUDGE = flag("--judge");
const BASELINE_PATH = opt("--baseline", "");
const OUT_PATH = opt("--out", path.resolve(__dirname, "../eval-report.json"));
/** Report and exit 0 even on a regression — for a scheduled run that alerts
 * through its report rather than through a red build. */
const SOFT = flag("--soft");

function readBaseline(): EvalReport | null {
  if (BASELINE_PATH === "" || !fs.existsSync(BASELINE_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) as EvalReport;
  } catch (err) {
    // A corrupt baseline must not silently become "no baseline" — that reads as
    // a first run and passes, which is the one outcome nobody would question.
    throw new Error(`baseline at ${BASELINE_PATH} is unreadable: ${String(err)}`);
  }
}

/**
 * Refuse to report a run the model did not actually serve.
 *
 * `FallbackProvider` degrades to the deterministic offline plan on quota
 * exhaustion, which is right for users and catastrophic for a measurement: the
 * canned plan validates perfectly, so a suite that ran entirely on it reports a
 * flawless 100% clean rate. Every generated summary carries the offline marker,
 * and one is enough to invalidate the run.
 */
function assertLive(summaries: string[]): void {
  const offline = summaries.filter((s) => /Offline fallback/i.test(s)).length;
  if (offline > 0) {
    throw new Error(
      `${offline}/${summaries.length} generations came back from the OFFLINE fallback — the model was unavailable or out of quota. Refusing to report: those runs would score a perfect clean rate off a canned plan.`
    );
  }
}

/**
 * The outcome for exactly this generation.
 *
 * By id, not by window: the eval shares a database with ordinary development
 * traffic, and aggregating a time window would fold whoever else generated a
 * dashboard this afternoon into the measurement.
 */
async function outcomeFor(dashboardId: string): Promise<GenerationOutcome | undefined> {
  return getGenerationOutcome(`gen-${dashboardId}`);
}

async function main(): Promise<void> {
  const baseline = readBaseline();
  const server = await startTestServer({ offline: false }); // real Gemini
  const samples: EvalSample[] = [];
  const summaries: string[] = [];
  let model = "unknown";

  try {
    const alice: ApiClient = apiClient(server.baseUrl, await login(server.baseUrl, "alice"));
    // Same env resolution the server subprocess used, so the label on the report
    // names the model that actually answered.
    const judgeProvider = new GeminiJsonProvider({ thinkingBudget: 0 });
    model = judgeProvider.modelName;

    for (const spec of EVAL_PROMPTS) {
      for (let i = 0; i < SAMPLES; i += 1) {
        const startedAt = Date.now();
        const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
          prompt: spec.prompt,
          requestId: `eval-${spec.id}-${i}-${startedAt}`,
        });
        const durationMs = Date.now() - startedAt;
        summaries.push(gen.agentSummary ?? "");

        const outcome = await outcomeFor(gen.dashboardId);
        if (outcome === undefined) {
          throw new Error(`no recorded outcome for ${gen.dashboardId} — is the metric wired up?`);
        }
        // What the generation SERVED the user — the compiled Blueprint, not the stored layout.
        if (gen.blueprint === undefined || gen.dashboard === undefined)
          throw new Error(`generate ${gen.dashboardId} returned no Blueprint`);
        const served = flattenWidgets(gen.blueprint).map(({ widget }) => ({
          type: typeOf(widget),
          title: widget.title ?? widget.id,
          ...(typeof widget.props.role === "string" && { role: widget.props.role }),
        }));
        const widgets = served.length;
        const judged =
          JUDGE &&
          (await judgeDashboard(
            async (p) =>
              (
                await judgeProvider.complete({ messages: [{ role: "user", content: p }] })
              ).content,
            spec.prompt,
            { title: gen.dashboard.title, widgets: served }
          ));
        samples.push({
          promptId: spec.id,
          sample: i,
          outcome,
          widgets,
          outOfBand: widgets < spec.expectWidgets.min || widgets > spec.expectWidgets.max,
          durationMs,
          ...(judged ? { judgeScore: judged.score, judgeNote: judged.note } : {}),
        });
        console.log(
          `  ${spec.id} #${i}: ${outcome.result}, ${widgets} widgets, ${durationMs}ms${
            judged ? `, rubric ${judged.score.toFixed(2)}` : ""
          }`
        );
      }
    }
  } finally {
    await server.close();
  }

  assertLive(summaries);

  const report = buildReport({
    runAt: new Date().toISOString(),
    model,
    suite: EVAL_PROMPTS.map((p) => p.id),
    samples,
  });
  const comparison = compareReports(report, baseline, DEFAULT_THRESHOLDS);

  fs.writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\n${formatReport(report, comparison)}\n\nreport written to ${OUT_PATH}`);

  const regressed = (comparison.regressions ?? []).length > 0;
  process.exit(regressed && !SOFT ? 1 : 0);
}

main().catch((err) => {
  console.error(`eval failed: ${String(err)}`);
  process.exit(2);
});
