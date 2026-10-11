import { KeyRegistry, scopeFor } from "@genui/i18n";
import type { ExperienceNode } from "@loom-ui/core";
import type { LayoutNode } from "./blueprint.js";
import { collectExperienceText } from "./experience-translatable.js";
import { type TranslatableText, collectBlueprintText } from "./translatable.js";

// ── What an author needs to see, and a reader must not ───────────────────────
//
// PRD §26, §45. A reader's experience of a missing translation is fluent English
// and no sign anything is wrong — that is what a mandatory defaultMessage buys.
// It also means the person who could FIX it has no signal either, unless one is
// built deliberately:
//
//   end user      sees "Export"
//   telemetry     records localization.fallback_used
//   the author    is told "falling back — no de-DE translation"
//
// Pure and testable on purpose. The panel that renders this lives in
// apps/authoring, which has no test runner, and logic that decides whether a
// string is translated is not the kind that should go unverified because of
// where its UI happens to sit.

export interface StringStatus {
  /** The catalogue key this string is filed under. */
  key: string;
  /** The English the Blueprint carries, and the fallback. */
  source: string;
  /** What a reader will actually see in this locale. */
  rendered: string;
  state: "translated" | "fallback";
  /** Where it appears, for someone who has to find it. */
  where?: string;
  /**
   * How much longer the translation is than the source, when notably longer.
   *
   * The concrete form of §26's "text expansion preview": a title that fits in
   * English and is 60% longer in German is the failure the stress test will
   * catch at a viewport, and this is the same fact visible before then, per
   * string, with the string named.
   */
  expansion?: number;
}

/** Below this ratio, a longer translation is unremarkable. */
const EXPANSION_THRESHOLD = 1.4;

/**
 * Classify every translatable string in a blueprint against a catalogue.
 *
 * Uses the SAME lookup order the server projects with — key first, then the
 * English text — so this cannot promise a translation the renderer will not use,
 * or report a fallback that will not happen.
 */
export function localizationStatus(
  root: LayoutNode,
  catalog: Readonly<Record<string, string>>
): StringStatus[] {
  return classify(collectBlueprintText(root), catalog);
}

/** `localizationStatus` over an Experience tree (6.2 / A4a). Same lookup, same rows. */
export function experienceLocalizationStatus(
  root: ExperienceNode,
  catalog: Readonly<Record<string, string>>
): StringStatus[] {
  return classify(collectExperienceText(root), catalog);
}

function classify(
  items: readonly TranslatableText[],
  catalog: Readonly<Record<string, string>>
): StringStatus[] {
  const registry = new KeyRegistry();
  return items.map((item) => {
    const key = item.key ?? registry.resolve(item.text, scopeFor(item.where));
    const hit = catalog[key] ?? catalog[item.text];
    const translated = typeof hit === "string" && hit !== "";
    const rendered = translated ? hit : item.text;
    const ratio = item.text.length === 0 ? 1 : rendered.length / item.text.length;
    return {
      key,
      source: item.text,
      rendered,
      state: translated ? "translated" : "fallback",
      ...(item.where !== undefined && { where: item.where }),
      ...(translated && ratio >= EXPANSION_THRESHOLD && { expansion: ratio }),
    };
  });
}

export interface Coverage {
  translated: number;
  total: number;
  /** 0–100, rounded. 100 for a blueprint with no text — nothing is missing. */
  percent: number;
}

export function coverageOf(rows: readonly StringStatus[]): Coverage {
  const translated = rows.filter((r) => r.state === "translated").length;
  return {
    translated,
    total: rows.length,
    percent: rows.length === 0 ? 100 : Math.round((translated / rows.length) * 100),
  };
}
