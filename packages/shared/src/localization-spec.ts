import {
  type KeyRecord,
  KeyRegistry,
  type LocalizationEntry,
  type LocalizationSpec,
  localizationEntry,
  localizationSpec,
  scopeFor,
} from "@genui/i18n";
import type { ExperienceNode } from "@loom-ui/core";
import type { LayoutNode } from "./blueprint.js";
import type { CanonicalDataShape } from "./data.js";
import { collectExperienceText } from "./experience-translatable.js";
import type { PublicLayoutSchema } from "./layout.js";
import {
  type TranslatableText,
  collectBlueprintText,
  collectDataText,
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

export interface SpecOptions {
  version?: string;
  /**
   * Keys already in use — from the previous spec, or assigned by hand.
   *
   * Passing them is what makes a regenerated spec keep its keys through a
   * REWORDING, which minting alone cannot: minting is a function of the words,
   * so changing the words would change the key and orphan every translation.
   */
  knownKeys?: readonly KeyRecord[];
  /** A registry shared across several specs, so their keys agree. */
  registry?: KeyRegistry;
}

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

function entriesFrom(items: TranslatableText[], registry: KeyRegistry): LocalizationEntry[] {
  return items.map((item) => {
    const constraints = constraintsFor(item);
    return localizationEntry({
      // A key the artifact already carries is authoritative. Otherwise one is
      // MINTED — deterministically, from the normalized words — so regenerating
      // a dashboard produces the same keys and its translations survive.
      key: item.key ?? registry.resolve(item.text, scopeFor(item.where)),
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
  options: SpecOptions = {}
): LocalizationSpec {
  const registry = options.registry ?? new KeyRegistry(options.knownKeys);
  return localizationSpec(
    namespace,
    entriesFrom(collectLayoutText(layout), registry),
    options.version
  );
}

/** The translation contract for an authoring blueprint's node tree. */
export function specFromBlueprint(
  namespace: string,
  root: LayoutNode,
  options: SpecOptions = {}
): LocalizationSpec {
  const registry = options.registry ?? new KeyRegistry(options.knownKeys);
  return localizationSpec(
    namespace,
    entriesFrom(collectBlueprintText(root), registry),
    options.version
  );
}

/** The translation contract for an Experience's node tree (6.2 / A4a). */
export function specFromExperience(
  namespace: string,
  root: ExperienceNode,
  options: SpecOptions = {}
): LocalizationSpec {
  const registry = options.registry ?? new KeyRegistry(options.knownKeys);
  return localizationSpec(
    namespace,
    entriesFrom(collectExperienceText(root), registry),
    options.version
  );
}

/**
 * One contract covering several artifacts.
 *
 * Deduplicated across them, because a phrase two dashboards share is one
 * translation task and sending it twice is how a glossary drifts.
 */
export function specFromMany(
  namespace: string,
  artifacts: {
    layout?: PublicLayoutSchema;
    blueprint?: LayoutNode;
    /** Pre-collected strings (an Experience's labels, read by the caller — no layout needed). */
    items?: TranslatableText[];
    /** An Experience's root, the successor of `blueprint` (6.2 / A4a). */
    experience?: ExperienceNode;
    /**
     * Hydrated data, when the caller has it.
     *
     * A table's COLUMN HEADERS and a chart's series labels live only here — the
     * layout names the widget, and the measure names come back from the tool at
     * render time. Without this they never reach the contract, and a translator
     * is never shown the words a reader actually reads across the top of a table.
     */
    data?: Record<string, CanonicalDataShape>;
  }[],
  options: SpecOptions = {}
): LocalizationSpec {
  const registry = options.registry ?? new KeyRegistry(options.knownKeys);
  const lists = artifacts.flatMap((a) => [
    ...(a.layout !== undefined ? [collectLayoutText(a.layout)] : []),
    ...(a.items !== undefined ? [a.items] : []),
    ...(a.blueprint !== undefined ? [collectBlueprintText(a.blueprint)] : []),
    ...(a.experience !== undefined ? [collectExperienceText(a.experience)] : []),
    ...(a.data !== undefined ? [collectDataText(a.data)] : []),
  ]);
  return localizationSpec(
    namespace,
    entriesFrom(mergeTranslatable(...lists), registry),
    options.version
  );
}
