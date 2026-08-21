import type { StringStatus } from "./localization-status.js";
import { coverageOf } from "./localization-status.js";

// ── Which languages have to be ready before this ships ───────────────────────
//
// PRD §30–31, §49. A Blueprint may reach production before every translation
// exists — that is the point of §32's independent rollout, and of a
// defaultMessage that always renders. But "may" is not "always": some languages
// are a commitment, and shipping a half-German page to a German market is worse
// than shipping nothing new.
//
// So a policy names which is which. Required locales gate the promotion;
// optional ones never do, and are reported so the gap is visible without being
// an obstacle.
//
// ── Read this against the file-based decision ────────────────────────────────
//
// Locale resources live in git. That already supplies most of §30's five-state
// model without any machinery: a translation is "approved" when its pull request
// is merged, reviewed by whoever reviews it, with the audit trail git keeps
// anyway. What git CANNOT do is refuse a promotion, because it does not know
// what a promotion is. That is the part built here, and deliberately the only
// part — a status field duplicating "is it merged" would be a second answer to
// a question that already has one, and the two would eventually disagree.

export interface ReleasePolicy {
  /** Locales that must be ready. A promotion is blocked until they are. */
  requiredLocales: string[];
  /** Locales offered but not gating. Reported, never blocking (§31). */
  optionalLocales?: string[];
  /**
   * The share of strings a required locale must have, 0–1.
   *
   * Not 1 by default. Insisting on every last string means one late-added
   * tooltip blocks a release, and the predictable response to that is to stop
   * requiring locales at all — a gate people route around protects nothing.
   */
  minimumCoverage?: number;
}

export const DEFAULT_MINIMUM_COVERAGE = 0.95;

export type LocaleReadiness = "ready" | "incomplete" | "missing";

export interface LocaleReport {
  locale: string;
  required: boolean;
  readiness: LocaleReadiness;
  translated: number;
  total: number;
  /** 0–1. */
  coverage: number;
  /** The strings still owed, for whoever has to go and get them. */
  missingKeys: string[];
}

export interface ReleaseEvaluation {
  locales: LocaleReport[];
  /** True when every REQUIRED locale is ready. */
  allowed: boolean;
  /** Why not, phrased for the person who hit the block. */
  blockers: string[];
}

/** How many keys to name before a list stops being useful. */
const MAX_KEYS_LISTED = 20;

/**
 * Decide whether a version may be promoted.
 *
 * `statusByLocale` is what `localizationStatus` produced per locale — passed in
 * rather than computed here so this stays pure, and so the same evaluation runs
 * in the authoring client and on the server without either needing a catalogue
 * loader.
 */
export function evaluateRelease(
  statusByLocale: ReadonlyMap<string, readonly StringStatus[]>,
  policy: ReleasePolicy
): ReleaseEvaluation {
  const threshold = policy.minimumCoverage ?? DEFAULT_MINIMUM_COVERAGE;
  const required = new Set(policy.requiredLocales);
  const seen = new Set<string>([...policy.requiredLocales, ...(policy.optionalLocales ?? [])]);

  const locales: LocaleReport[] = [];
  for (const locale of seen) {
    const rows = statusByLocale.get(locale);
    if (rows === undefined) {
      locales.push({
        locale,
        required: required.has(locale),
        readiness: "missing",
        translated: 0,
        total: 0,
        coverage: 0,
        missingKeys: [],
      });
      continue;
    }
    const { translated, total } = coverageOf(rows);
    // A locale with nothing to translate is ready, not empty: there is no work
    // outstanding, and reporting 0% would read as a failure.
    const coverage = total === 0 ? 1 : translated / total;
    locales.push({
      locale,
      required: required.has(locale),
      readiness: coverage >= threshold ? "ready" : "incomplete",
      translated,
      total,
      coverage,
      missingKeys: rows
        .filter((r) => r.state === "fallback")
        .map((r) => r.key)
        .slice(0, MAX_KEYS_LISTED),
    });
  }
  // Worst first: the list is read to find out what to do next.
  locales.sort((a, b) => a.coverage - b.coverage);

  const blockers = locales
    .filter((l) => l.required && l.readiness !== "ready")
    .map((l) =>
      l.readiness === "missing"
        ? `${l.locale} is required and has no catalogue`
        : `${l.locale} is required and ${Math.round(l.coverage * 100)}% translated (needs ${Math.round(
            threshold * 100
          )}%)`
    );

  return { locales, allowed: blockers.length === 0, blockers };
}

/** Parse a policy file, tolerating an absent or malformed one. */
export function parseReleasePolicy(value: unknown): ReleasePolicy | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const required = list(raw.requiredLocales);
  const optional = list(raw.optionalLocales);
  // A policy naming nothing is not a policy. Returning undefined rather than an
  // empty one keeps "no policy configured" distinguishable from "configured to
  // require nothing", and only the first should silently allow everything.
  if (required.length === 0 && optional.length === 0) return undefined;
  const minimum =
    typeof raw.minimumCoverage === "number" && raw.minimumCoverage >= 0 && raw.minimumCoverage <= 1
      ? raw.minimumCoverage
      : undefined;
  return {
    requiredLocales: required,
    ...(optional.length > 0 && { optionalLocales: optional }),
    ...(minimum !== undefined && { minimumCoverage: minimum }),
  };
}
