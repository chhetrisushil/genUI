import {
  type LocalizationEntry,
  type LocalizationSpec,
  localizationEntry,
  localizationSpec,
} from "@genui/i18n";
import type { LayoutNode } from "./blueprint.js";
import type { PublicLayoutSchema } from "./layout.js";
import {
  type TranslatableText,
  collectBlueprintText,
  collectLayoutText,
  mergeTranslatable,
} from "./translatable.js";

// ── Turning an artifact into a translation contract ──────────────────────────
//
// PRD §13–14. The Specification is DERIVED from the Blueprint, never maintained
// beside it, so the two cannot disagree about what the product says.
//
// Built on the same traversal as translation itself, which is the property worth
// protecting: a string that is translated is necessarily a string a translator is
// told about, and a string nobody translates never appears in the contract.

/**
 * What ROLE the string plays, phrased for someone who has never seen the code.
 *
 * Deliberately not a repeat of `uiLocation`: the path says WHERE, this says what
 * KIND of thing it is, and a translator needs both. "Dashboard > Revenue > title"
 * plus "Widget title, one line" is actionable; the path twice is not.
 */
function contextFor(item: TranslatableText): string {
  const where = item.where;
  if (where === "Dashboard > title") return "Dashboard page title";
  if (where?.endsWith("> title") === true) return "Widget title — one line, limited width";
  if (where?.endsWith("> text") === true) return "Explanatory prose inside a widget";
  return item.origin === "data"
    ? "A measure name from live data — a column header or series label, not a value"
    : "Dashboard content";
}

/**
 * Length limits inferred from where a string sits.
 *
 * A guess, and a deliberately loose one — the point is to warn a translator that
 * a column header has less room than a paragraph, not to reject their work. The
 * real check is the rendered stress test (§27), which measures rather than
 * assumes.
 */
function constraintsFor(item: TranslatableText): { maxLines: number } | undefined {
  const where = item.where ?? "";
  if (where.endsWith("> title")) return { maxLines: 1 };
  if (item.origin === "data") return { maxLines: 1 };
  return undefined;
}

function entriesFrom(items: TranslatableText[]): LocalizationEntry[] {
  return items.map((item) => {
    const constraints = constraintsFor(item);
    return localizationEntry({
      // Until keys are minted (PRD §11, the next slice), a message's key IS its
      // English text — the same identity the shipped catalogue already uses, so
      // a spec generated today stays valid as keys are adopted.
      key: item.key ?? item.text,
      sourceMessage: item.text,
      context: contextFor(item),
      ...(item.where !== undefined && { uiLocation: item.where }),
      ...(constraints !== undefined && { constraints }),
    });
  });
}

/** The translation contract for one rendered dashboard. */
export function specFromLayout(
  namespace: string,
  layout: PublicLayoutSchema,
  version?: string
): LocalizationSpec {
  return localizationSpec(namespace, entriesFrom(collectLayoutText(layout)), version);
}

/** The translation contract for an authoring blueprint's node tree. */
export function specFromBlueprint(
  namespace: string,
  root: LayoutNode,
  version?: string
): LocalizationSpec {
  return localizationSpec(namespace, entriesFrom(collectBlueprintText(root)), version);
}

/**
 * One contract covering several artifacts.
 *
 * Deduplicated across them, because a phrase two dashboards share is one
 * translation task and sending it twice is how a glossary drifts.
 */
export function specFromMany(
  namespace: string,
  artifacts: { layout?: PublicLayoutSchema; blueprint?: LayoutNode }[],
  version?: string
): LocalizationSpec {
  const lists = artifacts.map((a) =>
    a.layout !== undefined
      ? collectLayoutText(a.layout)
      : a.blueprint !== undefined
        ? collectBlueprintText(a.blueprint)
        : []
  );
  return localizationSpec(namespace, entriesFrom(mergeTranslatable(...lists)), version);
}
