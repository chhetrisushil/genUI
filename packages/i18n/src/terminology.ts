import type { LocaleResource, LocalizationSpec } from "./spec.js";

// ── Keeping one word one word ────────────────────────────────────────────────
//
// PRD §53 lists terminology enforcement among the AI-assisted capabilities. It
// does not need a model, and is better without one: whether "Revenue" was
// rendered as the agreed "Umsatz" is a lookup, and a lookup is reviewable,
// explicable and free.
//
// The problem it solves is real and cumulative. Two translators, or one
// translator six months apart, render "Revenue" as "Umsatz" and "Erlös". Both
// are correct German. The product now says two things where it used to say one,
// nobody can search for either reliably, and the drift is invisible in review
// because each string is right on its own.
//
// Warnings, never errors. A term legitimately inflects — German declines nouns,
// and "Umsatzes" is "Umsatz" in a genitive — so a checker that blocked on an
// inexact match would be wrong more often than the translator. It flags for a
// person; it does not decide.

export interface GlossaryTerm {
  /** The English term. */
  source: string;
  /** The agreed rendering per locale. */
  translations?: Record<string, string>;
  /** A product name, a code, a legal phrase: must survive verbatim. */
  doNotTranslate?: boolean;
  /** Why, for whoever meets this in a report. */
  note?: string;
}

export interface Glossary {
  terms: GlossaryTerm[];
}

export interface TerminologyFinding {
  key: string;
  term: string;
  detail: string;
}

/** Case-insensitive whole-word-ish containment. */
function mentions(haystack: string, needle: string): boolean {
  if (needle === "") return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Unicode letters count as word characters; `\b` does not know that, and a
  // term followed by a German case ending must still count as a mention.
  return new RegExp(`(^|[^\\p{L}])${escaped}`, "iu").test(haystack);
}

/**
 * Check a locale resource against the glossary.
 *
 * Only strings that actually contain the term are considered, so a glossary of
 * two hundred terms costs nothing on a message mentioning none of them.
 */
export function checkTerminology(
  spec: LocalizationSpec,
  resource: LocaleResource,
  glossary: Glossary
): TerminologyFinding[] {
  const findings: TerminologyFinding[] = [];
  const byKey = new Map(spec.entries.map((e) => [e.key, e]));

  for (const [key, value] of Object.entries(resource.messages)) {
    const entry = byKey.get(key);
    if (entry === undefined) continue;
    const text = typeof value === "string" ? value : value.message;
    if (text.trim() === "") continue;

    for (const term of glossary.terms) {
      if (!mentions(entry.sourceMessage, term.source)) continue;

      if (term.doNotTranslate === true) {
        // The whole point of the flag: it must come through untouched.
        if (!mentions(text, term.source)) {
          findings.push({
            key,
            term: term.source,
            detail: `"${term.source}" must not be translated${
              term.note === undefined ? "" : ` (${term.note})`
            }, and does not appear in the translation`,
          });
        }
        continue;
      }

      const agreed = term.translations?.[resource.locale];
      if (agreed === undefined || agreed === "") continue;
      if (!mentions(text, agreed)) {
        findings.push({
          key,
          term: term.source,
          detail: `"${term.source}" is agreed to be "${agreed}" in ${resource.locale}, which this translation does not use`,
        });
      }
    }
  }
  return findings;
}

/** Parse a glossary file, ignoring entries that are not usable. */
export function parseGlossary(value: unknown): Glossary | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = (value as { terms?: unknown }).terms;
  if (!Array.isArray(raw)) return undefined;
  const terms = raw.filter(
    (t): t is GlossaryTerm =>
      t !== null && typeof t === "object" && typeof (t as GlossaryTerm).source === "string"
  );
  return terms.length === 0 ? undefined : { terms };
}
