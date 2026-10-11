import { messageOf } from "@genui/i18n";
import type { PublicLayoutSchema } from "@genui/shared";
import { z } from "zod";

// ── The rubric judge ─────────────────────────────────────────────────────────
//
// Everything else in the eval measures whether a dashboard WORKS. This measures
// whether it is any good, which no schema can: a plan can validate perfectly and
// still answer a different question than the one asked, restate the same metric
// in three widgets, or title everything "Revenue".
//
// Two deliberate limits:
//
//   - It is REPORTED, never gated hard. An LLM judge is itself a model with a
//     bad day, and a build that fails because one judge call was grumpy is a
//     build people learn to re-run without reading.
//   - It is OFF by default. Judging doubles the model calls, and the free tier
//     allows 20 a day — a suite that cannot be afforded is a suite that never
//     runs. `--judge` turns it on when there is budget.
//
// The criteria are fixed and few. A rubric that changes is a rubric whose scores
// cannot be compared across runs, which is the only thing they are for.

export const CRITERIA = [
  {
    id: "answers",
    question: "Does the dashboard answer the question that was actually asked?",
  },
  {
    id: "proportionate",
    question:
      "Is the amount of dashboard proportionate to the request — neither one widget for an open-ended ask nor a wall of widgets for a single number?",
  },
  {
    id: "distinct",
    question:
      "Does each widget earn its place, or do several restate the same metric in different shapes?",
  },
  {
    id: "titles",
    question:
      "Are the titles specific and distinct enough that a reader could tell the widgets apart in a list?",
  },
] as const;

export const JudgeVerdictSchema = z.object({
  scores: z.record(z.enum(["yes", "partly", "no"])),
  note: z.string().max(300),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

const POINTS: Record<string, number> = { yes: 1, partly: 0.5, no: 0 };

/**
 * A compact description of what was generated.
 *
 * Deliberately NOT the raw layout JSON: opaque handles, positions and configs
 * are noise a judge will happily comment on, and a judge distracted by grid
 * coordinates is not reading the titles. It sees what a reader would see.
 */
export function describeLayout(layout: PublicLayoutSchema): string {
  const widgets = layout.components.map(
    (c) =>
      `- ${c.type}: "${messageOf(c.title ?? c.id)}"${c.role === undefined ? "" : ` [${c.role}]`}`
  );
  return [`Title: ${messageOf(layout.title)}`, `Widgets (${widgets.length}):`, ...widgets].join(
    "\n"
  );
}

/** What a viewer was served for a dashboard: its title and each widget's type, title and role. */
export interface JudgeWire {
  title: string;
  widgets: { type: string; title: string; role?: string }[];
}

/** The same compact description, from the served Blueprint's widgets (slice 6.2, R1). */
export function describeWire(wire: JudgeWire): string {
  const widgets = wire.widgets.map(
    (w) => `- ${w.type}: "${w.title}"${w.role === undefined ? "" : ` [${w.role}]`}`
  );
  return [`Title: ${wire.title}`, `Widgets (${widgets.length}):`, ...widgets].join("\n");
}

const describeSubject = (subject: PublicLayoutSchema | JudgeWire): string =>
  "components" in subject ? describeLayout(subject) : describeWire(subject);

export function judgePrompt(userPrompt: string, layout: PublicLayoutSchema | JudgeWire): string {
  return [
    "You are grading a generated dashboard against the request it was built from.",
    'Answer each question with exactly "yes", "partly" or "no". Be strict: "yes" means a competent analyst would have no note.',
    "",
    `REQUEST: ${userPrompt}`,
    "",
    "GENERATED DASHBOARD:",
    describeSubject(layout),
    "",
    "QUESTIONS:",
    ...CRITERIA.map((c) => `- ${c.id}: ${c.question}`),
    "",
    'Reply with JSON only: {"scores":{"<id>":"yes|partly|no",...},"note":"<one sentence on the weakest point>"}',
  ].join("\n");
}

export interface JudgeResult {
  /** 0..1 — the mean over the criteria. */
  score: number;
  note: string;
}

/**
 * Turn a judge reply into a score.
 *
 * MISSING CRITERIA COUNT AS ZERO. A judge that answers two of four questions has
 * not given the dashboard four-out-of-four on the two it liked; scoring only
 * what came back would reward a model for saying less, and would make the score
 * silently drift upward as replies got lazier.
 */
export function scoreVerdict(verdict: JudgeVerdict): JudgeResult {
  const total = CRITERIA.reduce((sum, c) => sum + (POINTS[verdict.scores[c.id]] ?? 0), 0);
  return { score: total / CRITERIA.length, note: verdict.note };
}

/**
 * Judge one dashboard. `complete` is injected so the caller owns the model, the
 * key and the budget — and so every rule above is testable without either.
 * Returns undefined when the judge could not be read: a missing score is honest,
 * and a default one would quietly move the mean.
 */
export async function judgeDashboard(
  complete: (prompt: string) => Promise<string>,
  userPrompt: string,
  layout: PublicLayoutSchema | JudgeWire
): Promise<JudgeResult | undefined> {
  let raw: string;
  try {
    raw = await complete(judgePrompt(userPrompt, layout));
  } catch {
    return undefined;
  }
  const json = /\{[\s\S]*\}/.exec(raw);
  if (json === null) return undefined;
  try {
    const parsed = JudgeVerdictSchema.safeParse(JSON.parse(json[0]));
    return parsed.success ? scoreVerdict(parsed.data) : undefined;
  } catch {
    return undefined;
  }
}
