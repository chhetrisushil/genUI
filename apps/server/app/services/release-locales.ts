import * as fs from "node:fs";
import * as path from "node:path";
import { defaultLocalesDir } from "@genui/i18n/node";
import {
  type ReleaseEvaluation,
  type ReleasePolicy,
  type StringStatus,
  evaluateRelease,
  experienceLocalizationStatus,
  parseReleasePolicy,
} from "@genui/shared";
import type { Experience } from "@loomwork/ui-core";
import { serverI18n } from "../i18n";

// ── The one thing git cannot do ──────────────────────────────────────────────
//
// Locale resources live in git, which already answers most of §30: a translation
// is approved when its pull request is merged, reviewed by whoever reviews it,
// with the history git keeps anyway. What git cannot do is refuse a PROMOTION,
// because it has no idea what one is.
//
// That is this module, and deliberately only that. A per-locale status field
// duplicating "is it merged" would be a second answer to a question that already
// has one, and two answers eventually disagree.

/** Where the policy lives: beside the catalogues it talks about. */
function policyPath(): string {
  return path.join(defaultLocalesDir(), "policy.json");
}

/**
 * The release policy, or undefined when none is configured.
 *
 * Read per call rather than cached. It changes about once a quarter, promotion
 * happens about as often, and a cached policy is one that keeps blocking a
 * release for a reason someone already fixed.
 */
export function releasePolicy(): ReleasePolicy | undefined {
  try {
    return parseReleasePolicy(JSON.parse(fs.readFileSync(policyPath(), "utf8")));
  } catch {
    return undefined;
  }
}

/**
 * How ready each policy locale is for this version.
 *
 * Coverage is computed against THIS blueprint's strings, not the whole
 * catalogue. A dashboard using forty of a thousand product strings is ready in
 * German when those forty are translated — gating it on the other 960 would
 * block a release on text it does not contain.
 */
export function evaluateReleaseLocales(
  version: Experience,
  policy: ReleasePolicy
): ReleaseEvaluation {
  const available = new Set(serverI18n.available(true));
  const byLocale = new Map<string, readonly StringStatus[]>();
  for (const locale of [...policy.requiredLocales, ...(policy.optionalLocales ?? [])]) {
    // A locale with no catalogue is left OUT of the map rather than entered as
    // empty, so the evaluation can tell "nobody has started this language" from
    // "it has been started and is behind" — different problems, different fixes.
    if (!available.has(locale)) continue;
    byLocale.set(locale, experienceLocalizationStatus(version.root, serverI18n.catalog(locale)));
  }
  return evaluateRelease(byLocale, policy);
}

/**
 * A release's locale manifest (§49).
 *
 * Derived rather than stored, and that is a consequence of the file-based
 * decision rather than a shortcut: the locale resources ARE files in git, so the
 * commit a release was cut from already names their exact contents. Recording a
 * second copy of that in a database would create something that can disagree
 * with the repository, and the repository would still be right.
 */
export interface ReleaseLocaleManifest {
  /** The owning lineage (the version's `experienceId`). */
  blueprintId: string;
  versionHash: string;
  policy: ReleasePolicy | null;
  evaluation: ReleaseEvaluation | null;
}

export function releaseManifest(version: Experience): ReleaseLocaleManifest {
  const policy = releasePolicy();
  return {
    blueprintId: version.experienceId,
    versionHash: version.versionHash,
    policy: policy ?? null,
    evaluation: policy === undefined ? null : evaluateReleaseLocales(version, policy),
  };
}
