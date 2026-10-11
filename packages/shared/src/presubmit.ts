import { stableStringify } from "./json.js";

/**
 * The presubmit report vocabulary: check results, the verdict, the registry snapshot a check reads
 * and the canonical (hashable) projection of a report. Isomorphic and free of any loom-ui VALUE
 * import, so it lives in the root barrel (the browser bundle reads `CheckResult` / `Verdict`); the
 * check ENGINE itself is server-side, behind `@genui/shared/governance`.
 */

export type CheckStatus = "pass" | "warn" | "fail";

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
}

export type Verdict = "pass" | "fail";

export interface PresubmitReport {
  versionHash: string;
  checks: CheckResult[];
  verdict: Verdict;
  warnings: number;
  createdAt?: string;
}

/** A point-in-time view of the tool registry, passed in by the caller (server). */
export interface RegistrySnapshot {
  /** Every tool the AUTHOR (elevated) principal can see, with its pinned schema hash. */
  tools: { name: string; schemaHash: string }[];
  /** Tool names a synthetic LEAST-PRIVILEGE principal can see — the subset a
   * production end-user could actually invoke. Absent ⇒ same as `tools`. */
  leastPrivilegeToolNames?: string[];
}

/** What the currently deployed client can render — the vocabulary floor to check against. */
export interface ClientFloor {
  minSdkVersion: string;
  components: { name: string; version: string }[];
}

/**
 * The vocabulary-floor check for a floor a migrated version carries (`authoring_hash_map.legacy_floor`).
 * An Experience's own floor is `{types: []}`, so promote reads the floor the rehash recorded
 * verbatim and compares its SDK version with the deployed client's. Same id, title and wording the
 * retired Blueprint check had; the per-component half is `checkRendererCoverage` now.
 */
export function checkMigratedVocabularyFloor(
  legacyFloor: { minSdkVersion: string },
  floor: ClientFloor
): CheckResult {
  const id = "vocabulary-floor";
  const title = "Vocabulary floor vs client";
  const problems: string[] = [];
  if (cmpVersion(legacyFloor.minSdkVersion, floor.minSdkVersion) > 0) {
    problems.push(
      `requires SDK ≥ ${legacyFloor.minSdkVersion} but the deployed client is ${floor.minSdkVersion}`
    );
  }
  return problems.length === 0
    ? { id, title, status: "pass", detail: "All components render on the deployed client floor." }
    : { id, title, status: "fail", detail: problems.join("; ") };
}

function cmpVersion(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function verdictOf(checks: CheckResult[]): Verdict {
  return checks.some((c) => c.status === "fail") ? "fail" : "pass";
}

/** The canonical, hashable projection of a report — the content bound to an approval.
 * Excludes `createdAt` so the evidence identity is the checks + verdict + version. */
export function canonicalReport(report: PresubmitReport): unknown {
  return {
    versionHash: report.versionHash,
    verdict: report.verdict,
    checks: report.checks.map((c) => ({ id: c.id, status: c.status, detail: c.detail })),
  };
}

/** Stable canonical string for hashing (server assigns the actual content address). */
export function canonicalReportString(report: PresubmitReport): string {
  return stableStringify(canonicalReport(report));
}
