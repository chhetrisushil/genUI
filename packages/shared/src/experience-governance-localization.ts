import type { LocalizedValue, MessageLike } from "@genui/i18n";
import { type Experience, walk } from "@loom-ui/core";
import { type Located, TEXT_KEYS, evaluateMessages } from "./governance-localization.js";
import type { CheckResult } from "./governance.js";
import { isExperienceText } from "./translatable.js";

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
