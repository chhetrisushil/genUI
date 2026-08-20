import { createHash } from "node:crypto";
import { appDb } from "./db";

// The machine-translation cache for GENERATED dashboard text (app.translations).
//
// Content-addressed on purpose: the key is a hash of the SOURCE TEXT, so a title
// like "Revenue by region" is translated once and every dashboard that ever uses
// those words — across every owner — reads the same row. Generated dashboards have
// a long tail but a short head of vocabulary, which is what keeps this from costing
// a model call per page view.

export type TranslationProvenance = "machine" | "human";

export interface TranslationRow {
  sourceText: string;
  translated: string;
  provenance: TranslationProvenance;
}

/** Stable key for one source string. Truncated: 128 bits is ample against
 * accidental collision, and the row keeps the source text for exact comparison. */
export function sourceHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);
}

/**
 * Cached translations for these exact strings, as a source→translated map.
 *
 * Reads by hash but VERIFIES the stored source text matches: a truncated hash makes
 * a collision astronomically unlikely rather than impossible, and silently showing
 * one dashboard's words on another's is not a failure mode worth leaving open.
 */
export async function getTranslations(
  locale: string,
  texts: readonly string[]
): Promise<Record<string, string>> {
  if (texts.length === 0) return {};
  const byHash = new Map(texts.map((t) => [sourceHash(t), t]));
  const { rows } = await appDb.query(
    `SELECT source_hash, source_text, translated
       FROM app.translations
      WHERE locale = $1 AND source_hash = ANY($2::text[])`,
    [locale, [...byHash.keys()]]
  );
  const out: Record<string, string> = {};
  for (const r of rows) {
    if (byHash.get(r.source_hash) === r.source_text) out[r.source_text] = r.translated;
  }
  return out;
}

/**
 * Record translations. Machine rows never overwrite a human-reviewed one, so a
 * corrected word stays corrected even if the same string is seen again later.
 */
export async function putTranslations(
  locale: string,
  entries: readonly { sourceText: string; translated: string }[],
  provenance: TranslationProvenance = "machine"
): Promise<void> {
  const usable = entries.filter((e) => e.sourceText !== "" && e.translated !== "");
  if (usable.length === 0) return;
  await appDb.query(
    `INSERT INTO app.translations (source_hash, locale, source_text, translated, provenance)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
     ON CONFLICT (source_hash, locale) DO UPDATE
       SET translated = EXCLUDED.translated,
           provenance = EXCLUDED.provenance,
           created_at = now()
     WHERE app.translations.provenance <> 'human' OR EXCLUDED.provenance = 'human'`,
    [
      usable.map((e) => sourceHash(e.sourceText)),
      usable.map(() => locale),
      usable.map((e) => e.sourceText),
      usable.map((e) => e.translated),
      usable.map(() => provenance),
    ]
  );
}

/**
 * Everything machine-translated for a locale, for review and export.
 *
 * The path back to the human workflow: this is what a reviewer reads, corrects, and
 * promotes into `locales/<tag>.json`, after which the catalogue outranks the cache.
 */
export async function listMachineTranslations(locale: string): Promise<TranslationRow[]> {
  const { rows } = await appDb.query(
    `SELECT source_text, translated, provenance
       FROM app.translations
      WHERE locale = $1 AND provenance = 'machine'
      ORDER BY source_text`,
    [locale]
  );
  return rows.map((r) => ({
    sourceText: r.source_text,
    translated: r.translated,
    provenance: r.provenance as TranslationProvenance,
  }));
}
