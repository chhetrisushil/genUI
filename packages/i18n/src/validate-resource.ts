import { isPlainMessage, messageParameters, parseMessage } from "./format.js";
import type { LocaleResource, LocalizationSpec } from "./spec.js";
import { sourceHash } from "./spec.js";

// ── Checking a translation before it ships ───────────────────────────────────
//
// PRD §17's round trip has two halves and only one of them is a file you hand
// over. The other is the file that comes BACK, and it is the last place a defect
// can still reach production: everything upstream of it — the extractor, the
// spec, the key registry, the presubmit gate — validates strings we wrote.
// A returned locale resource is written by someone outside this repository, in a
// tool we do not control, and is otherwise merged on trust.
//
// The failures are specific and none of them are hypothetical:
//
//   "{count, plural, other {# Bestellungen"     unbalanced — renders literally
//   "Hallo, Sie haben Bestellungen"             {count} dropped — a hole in the
//                                               sentence, and no error anywhere
//   "Hallo {nombre}"                            a parameter INVENTED; renders
//                                               as the literal text "{nombre}"
//   "{n, plural, one {...}}"                    no `other` arm — fine in German,
//                                               throws in Polish
//
// The last one is why this cannot be left to review: a reviewer reading German
// sees a correct German sentence. The defect is in a language neither of them
// is looking at.

export type ResourceIssueSeverity = "error" | "warning";

export interface ResourceIssue {
  severity: ResourceIssueSeverity;
  key: string;
  detail: string;
}

export interface ResourceValidation {
  locale: string;
  issues: ResourceIssue[];
  /** No errors. Warnings do not block — they are for a human to weigh. */
  ok: boolean;
  /** Keys carrying a real translation. */
  translated: number;
}

/** The text of a resource entry, whichever form it is in. */
function textOf(value: string | { message: string }): string {
  return typeof value === "string" ? value : value.message;
}

/**
 * A machine suggestion nobody has reviewed.
 *
 * Counted as untranslated rather than validated, which is what makes the draft
 * workflow safe by SHAPE rather than by policy: a package handed back without
 * being reviewed installs nothing, instead of installing machine output that
 * happens to be syntactically valid.
 */
function isDraft(value: string | { draft?: boolean }): boolean {
  return typeof value !== "string" && value.draft === true;
}

function hashOf(value: string | { message: string; sourceHash?: string }): string | undefined {
  return typeof value === "string" ? undefined : value.sourceHash;
}

/**
 * Validate a returned locale resource against the specification it answers.
 *
 * Errors are defects in the FILE and block an import. Warnings are judgements a
 * person should make — a translation identical to its source may be a word that
 * genuinely does not change, or may be one nobody got to.
 */
export function validateLocaleResource(
  spec: LocalizationSpec,
  resource: LocaleResource
): ResourceValidation {
  const issues: ResourceIssue[] = [];
  const byKey = new Map(spec.entries.map((e) => [e.key, e]));
  let translated = 0;

  for (const [key, value] of Object.entries(resource.messages)) {
    const entry = byKey.get(key);
    if (entry === undefined) {
      // Not an error: a resource may legitimately still hold a string the
      // product has since dropped, and refusing the whole file for it would
      // make every deletion a translator's problem.
      issues.push({
        severity: "warning",
        key,
        detail: "not in the specification — the product no longer has this string",
      });
      continue;
    }

    const text = textOf(value);
    if (text.trim() === "" || isDraft(value)) continue; // untranslated, and honestly so
    translated++;

    // 1. Syntax. A message that does not parse renders as its own source text.
    if (!isPlainMessage(text)) {
      try {
        parseMessage(text);
      } catch (err) {
        issues.push({
          severity: "error",
          key,
          detail: `malformed message: ${err instanceof Error ? err.message : "unparseable"}`,
        });
        continue;
      }
    }

    // 2. Parameters, in both directions.
    const sourceParams = new Set(messageParameters(entry.sourceMessage).map((p) => p.name));
    const targetParams = new Set(messageParameters(text).map((p) => p.name));
    for (const name of sourceParams) {
      if (!targetParams.has(name)) {
        issues.push({
          severity: "error",
          key,
          detail: `"{${name}}" is missing — the translation would render with a hole in it`,
        });
      }
    }
    for (const name of targetParams) {
      if (!sourceParams.has(name)) {
        issues.push({
          severity: "error",
          key,
          detail: `"{${name}}" is not a parameter of this message — it would render literally`,
        });
      }
    }

    // 3. Plural completeness. Which categories a language needs is a property
    //    OF THAT LANGUAGE, so a reviewer reading the translation cannot see
    //    this: the arm that is missing is one their language never uses.
    if (/\{[^}]*,\s*(?:plural|selectordinal|select)\b/u.test(text) && !/\bother\s*\{/u.test(text)) {
      issues.push({
        severity: "error",
        key,
        detail: 'plural/select with no "other" arm — throws for values the arms do not cover',
      });
    }

    // 4. Staleness. A translation carrying the hash of an older source answered
    //    a question the product no longer asks.
    const against = hashOf(value);
    if (against !== undefined && against !== entry.sourceHash) {
      issues.push({
        severity: "warning",
        key,
        detail: `translated against an older source ("${entry.sourceMessage}" has changed since)`,
      });
    }

    // 5. Length, where the specification said there was a limit.
    const max = entry.constraints?.maxLength;
    if (max !== undefined && text.length > max) {
      issues.push({
        severity: "warning",
        key,
        detail: `${text.length} characters, over the ${max} this slot has room for`,
      });
    }

    // 6. Identical to the source. Often correct ("Status", "OK"), sometimes a
    //    row someone pasted through untouched — which is why it is a warning
    //    and not an error.
    if (text === entry.sourceMessage && entry.sourceMessage.length > 12) {
      issues.push({
        severity: "warning",
        key,
        detail: "identical to the English — check this was intended",
      });
    }
  }

  // 7. What the file does not answer at all. Reported once, as a count: listing
  //    800 missing keys individually buries the six real errors above them.
  const missing = spec.entries.filter((e) => {
    const value = resource.messages[e.key];
    return value === undefined || textOf(value).trim() === "" || isDraft(value);
  });
  if (missing.length > 0) {
    issues.push({
      severity: "warning",
      key: "",
      detail: `${missing.length} of ${spec.entries.length} strings have no translation yet`,
    });
  }

  return {
    locale: resource.locale,
    issues,
    ok: !issues.some((i) => i.severity === "error"),
    translated,
  };
}

/**
 * Stamp each translation with the source it was made against.
 *
 * Run on IMPORT rather than asked of the translator: the hash is our bookkeeping,
 * not theirs, and a field a person has to copy correctly by hand is a field that
 * will eventually be wrong. Once stamped, `resourceStatus` can tell a current
 * translation from a stale one per key.
 */
export function stampSourceHashes(
  spec: LocalizationSpec,
  resource: LocaleResource
): LocaleResource {
  const byKey = new Map(spec.entries.map((e) => [e.key, e]));
  const messages: LocaleResource["messages"] = {};
  for (const [key, value] of Object.entries(resource.messages)) {
    const text = textOf(value);
    const entry = byKey.get(key);
    messages[key] =
      entry === undefined
        ? value
        : { message: text, sourceHash: entry.sourceHash ?? sourceHash(entry.sourceMessage) };
  }
  return { ...resource, messages };
}
