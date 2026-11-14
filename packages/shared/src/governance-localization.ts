import {
  type LocalizedValue,
  type MessageLike,
  isLocalizedValue,
  isPlainMessage,
  messageParameters,
  parseMessage,
} from "@genui/i18n";
import { type Experience, walk } from "@loomwork/ui-core";
import type { CheckResult, CheckStatus } from "./presubmit.js";
import { isExperienceText } from "./translatable.js";

// ── Localization as a presubmit gate ─────────────────────────────────────────
//
// PRD §28–29, §50. The invariants the rest of the localization work depends on
// are all of the "true until someone forgets" kind: every message has a
// defaultMessage, keys are unique, ICU is well-formed, no number is baked into a
// string. None of them survive on care alone across a codebase this size, which
// is what a machine gate is for.
//
// §50 draws the line this follows exactly: a BUILD-TIME localization error fails
// presubmit, because it is a defect in the artifact and can be fixed before
// anyone sees it. A RUNTIME availability problem — a locale file missing, a
// registry down — degrades gracefully instead, because a reader losing their
// language is better than a reader losing the page.
//
// ── What this deliberately does not check ────────────────────────────────────
//
// §29 also lists text overflow, RTL incompatibility and accessibility
// localization. None is decidable from a blueprint: they need a rendered page at
// a real width in a real locale, which is the stress-test stage. This check
// SAYS so in its own detail rather than passing quietly and letting a green
// report imply coverage it does not have.

/** Where a message lives, for a report a human has to act on. */
export interface Located {
  value: MessageLike;
  where: string;
}

/** Prop names that hold prose rather than configuration. */
export const TEXT_KEYS = new Set([
  "title",
  "text",
  "label",
  "placeholder",
  "submitLabel",
  "headline",
  "detail",
  "description",
  "ariaLabel",
]);

// ── The individual rules ─────────────────────────────────────────────────────

/** A key must be usable as an identifier: dotted, lowercase-ish, no spaces. */
const VALID_KEY = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i;

/**
 * Presentation baked into a source string.
 *
 * Each of these renders wrongly for most of the world and — worse — cannot be
 * undone downstream: once a tool has produced "$1,234.56" the number is gone and
 * no locale can recover it (PRD §5.5, §21).
 */
const BAKED_IN: { pattern: RegExp; what: string }[] = [
  { pattern: /[$€£¥]\s?\d/u, what: "a currency symbol next to a number" },
  { pattern: /\d[\d.,]*\s?(?:USD|EUR|GBP|JPY)\b/u, what: "a currency code next to a number" },
  { pattern: /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/u, what: "a numeric date" },
  { pattern: /\b(?:MM|DD|YYYY)[/\-.]/u, what: "a date format template" },
  { pattern: /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/u, what: "US digit grouping" },
  { pattern: /\b(?:PST|PDT|EST|EDT|CST|CDT)\b/u, what: "a US timezone abbreviation" },
  { pattern: /\bUTC[+-]\d/u, what: "a fixed UTC offset" },
];

function result(id: string, title: string, status: CheckStatus, detail: string): CheckResult {
  return { id, title, status, detail };
}

/**
 * The rules over a list of located messages, whatever model they were collected from. The
 * Experience check runs it.
 */
export function evaluateMessages(messages: Located[]): CheckResult {
  const id = "localization";
  const title = "Localization";

  const failures: string[] = [];
  const warnings: string[] = [];
  const keyOwners = new Map<string, string>();

  for (const { value, where } of messages) {
    const text = isLocalizedValue(value) ? value.defaultMessage : value;

    if (isLocalizedValue(value)) {
      // §12: the defaultMessage is the whole reason a Blueprint is renderable
      // without a locale resource. Empty means a blank UI in every language,
      // including the source one.
      if (value.defaultMessage.trim() === "") {
        failures.push(`${where}: localized value with an empty defaultMessage`);
      } else if (value.defaultMessage === value.key) {
        // Someone filled the field to satisfy the type. It renders the key.
        failures.push(`${where}: defaultMessage is the key ("${value.key}")`);
      }
      if (value.key.trim() === "" || !VALID_KEY.test(value.key)) {
        failures.push(`${where}: invalid key "${value.key}"`);
      }

      const owner = keyOwners.get(value.key);
      if (owner !== undefined && owner !== text) {
        // Two different strings under one key: whichever is translated first
        // wins, and the other silently renders someone else's words.
        failures.push(`duplicate key "${value.key}" over different text (${where})`);
      } else {
        keyOwners.set(value.key, text);
      }

      // §29: parameters declared and parameters used must agree, in both
      // directions. An undeclared one has no value to render; a declared-but-
      // unused one is a binding computed for nothing, and usually a typo.
      if (value.params !== undefined) {
        const used = new Set(messageParameters(text).map((p) => p.name));
        const declared = new Set(Object.keys(value.params));
        for (const name of used) {
          if (!declared.has(name)) failures.push(`${where}: "{${name}}" has no binding`);
        }
        for (const name of declared) {
          if (!used.has(name)) warnings.push(`${where}: binding "${name}" is never used`);
        }
      }
    }

    if (text.trim() === "") continue;

    // ICU that does not parse renders as its own source text to every reader.
    if (!isPlainMessage(text)) {
      try {
        parseMessage(text);
      } catch (err) {
        failures.push(`${where}: ${err instanceof Error ? err.message : "malformed message"}`);
        continue;
      }
      // A plural or select with no `other` arm throws for any value outside the
      // arms it does list — and which values those are differs by language, so
      // it can pass in English and fail in Polish.
      if (
        /\{[^}]*,\s*(?:plural|selectordinal|select)\b/u.test(text) &&
        !/\bother\s*\{/u.test(text)
      ) {
        failures.push(`${where}: plural/select with no "other" arm`);
      }
    }

    for (const { pattern, what } of BAKED_IN) {
      if (pattern.test(text)) {
        warnings.push(`${where}: ${what} — "${clip(text)}"`);
        break;
      }
    }
  }

  const notCovered =
    "Text overflow, RTL and accessibility localization need a rendered page and are checked by the locale stress test, not here.";

  if (failures.length > 0) {
    return result(
      id,
      title,
      "fail",
      `${failures.length} localization error(s): ${failures.slice(0, 8).join("; ")}${
        failures.length > 8 ? `; and ${failures.length - 8} more` : ""
      }`
    );
  }
  if (warnings.length > 0) {
    return result(
      id,
      title,
      "warn",
      `${warnings.length} warning(s): ${warnings.slice(0, 6).join("; ")}${
        warnings.length > 6 ? `; and ${warnings.length - 6} more` : ""
      }. ${notCovered}`
    );
  }
  return result(
    id,
    title,
    "pass",
    `${messages.length} message(s) checked: every one has renderable source text, a unique well-formed key, valid ICU and no baked-in formatting. ${notCovered}`
  );
}

function clip(text: string): string {
  return text.length <= 60 ? text : `${text.slice(0, 57)}…`;
}

// ── The localization gate over an Experience (6.2 / A4a) ─────────────────────
//
// `checkLocalization` retyped for loom-ui's model. The RULES are the old ones, run by the SAME
// function (`evaluateMessages`), so a defect reads identically before and after the migration:
// only what is collected differs.
//
//   - a node's `label` stands where `props.title` stood (reported as `widget <id>.props.title`);
//     a container's `title` is a new slot (`container <id>.title`);
//   - `{ key, fallback }` with key === fallback is a BARE string (spec 4.4: a bare string becomes
//     `key = text`), so it is checked as text only, with no key rules: it has no key to be wrong.
//     EXCEPT when that key is minted-shaped (`widget.revenue`): then it is a real key whose fallback
//     was filled with itself, and the key rules run (see `MINTED_KEY`);
//   - a keyed text maps to the old localized value (`fallback` is the `defaultMessage`);
//   - there are no `params`: loom-ui's text has none, so "placeholder has no binding" cannot
//     occur here (the converter refuses a message that carries them, U4).

const MAX_SCAN_DEPTH = 6;

// A minted key is identifier-shaped AND structured (`widget.revenue`, `a-b`, `a_b`): the dotted form
// every key the system mints takes. English text ("Revenue", "Revenue by region") is either a
// single word or has spaces, so it is not one. A key that IS its fallback and looks minted is a
// key someone filled the fallback of to satisfy the type: it runs the key rules and fails
// ("defaultMessage is the key"), as it did before the migration.
const MINTED_KEY = /^[a-z0-9]+(?:[._-][a-z0-9]+)+$/i;

const asMessage = (t: { key: string; fallback: string }): MessageLike =>
  t.key === t.fallback && !MINTED_KEY.test(t.key)
    ? t.fallback
    : ({ kind: "localized", key: t.key, defaultMessage: t.fallback } satisfies LocalizedValue);

/** Every user-visible message in an Experience, with a path to it. */
export function experienceMessages(exp: Experience): Located[] {
  const found: Located[] = [];
  const scan = (value: unknown, where: string, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    if (isExperienceText(value)) {
      found.push({ value: asMessage(value), where });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => scan(v, `${where}[${i}]`, depth + 1));
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>))
        scan(v, `${where}.${k}`, depth + 1);
      return;
    }
    // A bare string in a text-bearing slot is still a message; it just has no key.
    if (typeof value === "string" && TEXT_KEYS.has(where.split(".").pop() ?? ""))
      found.push({ value, where });
  };
  walk(exp.root, (node) => {
    if (node.kind === "semantic") {
      // The old order: the prop bag, with the title among it.
      scan(node.props, `widget ${node.id}.props`, 0);
      if (node.label !== undefined) scan(node.label, `widget ${node.id}.props.title`, 0);
    } else if (node.title !== undefined) {
      scan(node.title, `container ${node.id}.title`, 0);
    }
  });
  return found;
}

export function checkExperienceLocalization(exp: Experience): CheckResult {
  return evaluateMessages(experienceMessages(exp));
}
