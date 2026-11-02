import { msg } from "@genui/i18n";

// ── Recognising loom's control-plane refusals, and saying them plainly ───────
// A LEAF module on purpose: run-workflow imports it, and `capabilities/grants.test.ts` derives what a
// flow reaches from its import closure, so this must not pull in the model effects (envelope.ts does).

export type RefusalKind = "killSwitch" | "registryUnavailable" | "rateLimit" | "budget" | "spawn";

/**
 * Which control-plane refusal `text` reports, or `undefined`.
 *
 * A refusal crosses a flow boundary as a string: a failed child's reason is `String(error)`, which is
 * `"<ClassName>: <message>"`. So this matches the CLASS NAME that loom gave the error, anchored to
 * start of text or after a separator ("child failed: "), never words inside a message: text a model
 * or a tool produced that happens to contain "stopped:" is not a refusal.
 * `describeStepError` (flows/run-workflow/flow.ts) prefixes the name for a refusal caught in-process
 * (only when `err.name` IS a refusal class), so both paths look the same here.
 */
const REFUSAL_HEAD =
  /^(?:[\w.-]+: )?(?:child failed: )?(KillSwitchEngagedError|RateLimitExceededError|QuotaExceededError|SpawnLimitExceededError): /;

export function classifyRefusal(text: string | undefined): RefusalKind | undefined {
  if (text === undefined) return undefined;
  // Anchored: a refusal's text BEGINS with its class name, optionally after the exact `child failed: `
  // prefix and/or the single `<stepId>: ` run-workflow puts on each step error (joined with "; ").
  // The name appearing later in arbitrary text (a tool's output, a model's reply) is not a refusal.
  let m: RegExpExecArray | null = null;
  let segment = text;
  for (const part of text.split("; ")) {
    m = REFUSAL_HEAD.exec(part);
    if (m !== null) {
      segment = part;
      break;
    }
  }
  switch (m?.[1]) {
    case "KillSwitchEngagedError":
      // loom turns a registry that cannot answer into a system-scope stop with this reason.
      return /registry unavailable/.test(segment) ? "registryUnavailable" : "killSwitch";
    case "RateLimitExceededError":
      return "rateLimit";
    case "QuotaExceededError":
      return "budget";
    case "SpawnLimitExceededError":
      return "spawn";
    default:
      return undefined;
  }
}

/**
 * A user-facing sentence for a recognised refusal, or `undefined` for anything else (which callers
 * must NOT forward: see `describeStepError`). The sentences are `msg()` catalogue keys, translated at
 * the HTTP boundary like every other UserFacingError.
 */
export function describeRefusal(text: string | undefined): string | undefined {
  switch (classifyRefusal(text)) {
    case "killSwitch":
      return msg("This feature has been paused by an administrator. Try again later.");
    case "registryUnavailable":
      return msg(
        "Administrative controls are temporarily unavailable, so this request was not run. Try again shortly."
      );
    case "rateLimit":
      return msg("The model is receiving too many requests right now. Try again in a moment.");
    case "budget":
      return msg(
        "This request used more of the model budget than one run is allowed, so it was stopped. Try a simpler request."
      );
    case "spawn":
      return msg(
        "This workflow needs more nested steps than one run is allowed, so it was stopped."
      );
    default:
      return undefined;
  }
}

/** The message a failed run shows its user: the refusal's plain sentence, else the run's own error. */
export function failureMessage(error: string | undefined, fallback: string): string {
  return describeRefusal(error) ?? error ?? fallback;
}
