import * as fs from "node:fs";
import * as path from "node:path";
import { type LlmRequest, type LlmResponse, textOf } from "@loomwork/llm";
import { z } from "zod";
import { OfflineLlmProvider } from "./offline";

// ── The golden plan corpus ───────────────────────────────────────────────────
// A set of recorded generate-plans — the shapes a real model actually emits,
// good and bad — replayed deterministically so the pipeline can be tested
// against more than the one canned dashboard OfflineLlmProvider returns.
//
// The corpus is TEST DATA (apps/server/test/corpus/plans), and nothing here is
// reachable unless GENUI_LLM_CORPUS names a directory: production never loads a
// corpus, and `OfflineLlmProvider` — which is a real user-facing degradation
// path when Gemini is down — keeps its behaviour exactly.
//
// WHY IT EXISTS: every hermetic test in this repo ran against a single valid
// plan, so "the system renders a known-good plan" was proven and "the system
// holds for an arbitrary model plan" was not. When live generation breaks
// something, the fix is to land the offending plan here FIRST — that turns a
// one-off model failure into a permanent regression test.

/** What the pipeline is expected to DO with a corpus plan. */
export const CorpusLabelSchema = z.enum(["valid", "repairable", "reject"]);
export type CorpusLabel = z.infer<typeof CorpusLabelSchema>;

export const CorpusEntrySchema = z.object({
  /** Stable id — the filename without .json. Used in test names. */
  name: z.string().regex(/^[a-z][a-z0-9-]*$/),
  /**
   * - `valid`     — parses, validates, hydrates. The happy path.
   * - `repairable`— parses the schema but fails `validatePlan` (bad tool, dead
   *                 dependency, wrong reshape output). The retry / partial-drop
   *                 path must catch it; the user must never see a broken widget.
   * - `reject`    — must NOT survive the zod gate at all.
   */
  label: CorpusLabelSchema,
  /** Why this plan is here — the failure it pins down, or where it came from. */
  note: z.string().min(1),
  /**
   * OPTIONAL extra selector: a case-insensitive regex matched against the
   * user's request. Every entry is ALWAYS selectable by the explicit token
   * `corpus:<name>`; this is only for a journey that wants to reach a plan
   * through a natural-sounding prompt. Keep such patterns narrow — a loose one
   * silently steals prompts from the offline composer's own branches.
   */
  match: z.string().optional(),
  /**
   * Declares that this plan's dependsOn graph contains a CYCLE, so the tests
   * assert the scheduler degrades (returns, with an unsatisfiable ordering it
   * reports) instead of asserting a valid topological order. Declared rather
   * than derived on purpose: deriving it would make the test agree with the
   * scheduler by construction and assert nothing.
   */
  cyclic: z.boolean().default(false),
  /**
   * Component ids KNOWN to end up with a tool argument that JSON cannot carry —
   * today, an unresolved `{{nodes.…}}` template, which `resolvePath` returns as
   * `undefined` and `JSON.stringify` then DROPS, so the tool is invoked without
   * an argument it required and nothing anywhere reports it.
   *
   * This field CHARACTERIZES that gap rather than excusing it: the suite asserts
   * the listed set exactly, so a new hole fails and a hole that stops
   * reproducing fails too, forcing the entry to be updated when it is fixed.
   */
  unresolvedParams: z.array(z.string()).default([]),
  /**
   * This plan must be caught by validatePlan's CHEAP STATIC GATE — the pass that
   * runs before any tool is called. Asserted in both directions: an entry that
   * declares it has to fail there, and a `repairable` entry that does not has to
   * SURVIVE it, which is what pins down that the later, expensive gates are the
   * ones carrying that case.
   */
  staticGate: z.boolean().default(false),
  /** The recorded model output, verbatim — deliberately UNTYPED here so a
   * malformed `reject` plan can be represented at all. */
  plan: z.unknown(),
});
export type CorpusEntry = z.infer<typeof CorpusEntrySchema>;

/**
 * Read every plan in `dir`, sorted by filename so replay order is stable.
 * Throws on a malformed entry: a corpus that silently skips files would report
 * coverage it does not have.
 */
export function loadCorpus(dir: string): CorpusEntry[] {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  return files.map((file) => {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    const parsed = CorpusEntrySchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`corpus entry ${file} is malformed: ${parsed.error.message}`);
    }
    const expected = file.replace(/\.json$/, "");
    if (parsed.data.name !== expected) {
      throw new Error(`corpus entry ${file} declares name "${parsed.data.name}"`);
    }
    return parsed.data;
  });
}

/** The corpus directory named by GENUI_LLM_CORPUS, or undefined when unset. */
export function corpusDirFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env.GENUI_LLM_CORPUS;
  return dir === undefined || dir === "" ? undefined : path.resolve(dir);
}

/**
 * The offline provider, but generate requests whose prompt matches a corpus
 * entry are served that entry's plan instead of the canned dashboard.
 *
 * Everything else — refine, repair, wizard, the ReAct agent's terminal turn —
 * falls through to `OfflineLlmProvider` unchanged, so a corpus only has to carry
 * the contract it is actually exercising.
 */
export class CorpusLlmProvider extends OfflineLlmProvider {
  private readonly entries: CorpusEntry[];

  constructor(entries: CorpusEntry[]) {
    super();
    this.entries = entries;
  }

  static fromDir(dir: string): CorpusLlmProvider {
    return new CorpusLlmProvider(loadCorpus(dir));
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    if (!request.tools?.length) {
      const system = [
        ...request.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)),
        request.system ?? "",
      ].join("\n");
      if (/complete dashboard plan|Turn the user's request/.test(system)) {
        // Match the REQUEST only, not the widget catalogue appended after it —
        // the catalogue names every widget type and would match nearly anything.
        const requestPart = request.messages
          .filter((m) => m.role !== "system")
          .map((m) => textOf(m.content))
          .join("\n")
          .split(/WIDGET CATALOGUE/i)[0];
        const hit = this.select(requestPart);
        if (hit !== undefined) {
          return { content: JSON.stringify(hit.plan), stopReason: "end_turn" };
        }
      }
    }
    return super.complete(request);
  }

  /**
   * Explicit token first, `match` regex second.
   *
   * `corpus:<name>` is the primary selector precisely BECAUSE it cannot collide:
   * a journey that asks for a plan by name gets that plan, and adding an entry
   * can never change what an existing prompt resolves to.
   */
  private select(requestPart: string): CorpusEntry | undefined {
    const token = /corpus:([a-z][a-z0-9-]*)/i.exec(requestPart);
    if (token !== null) {
      const named = this.entries.find((e) => e.name === token[1].toLowerCase());
      if (named !== undefined) return named;
    }
    return this.entries.find(
      (e) => e.match !== undefined && new RegExp(e.match, "i").test(requestPart)
    );
  }
}
