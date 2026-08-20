/**
 * What locales exist, discovered rather than declared.
 *
 * The translation team ships locale files; nobody wants them editing a hard-coded
 * list in our source to make one appear. The server enumerates `locales/*.json` and
 * serves the result at `/locales/index.json`, so dropping in `de.json` is the whole
 * deployment step for a new language.
 */
export interface LocaleManifest {
  /** Available locale tags, source locale first. */
  locales: string[];
}

/**
 * The locale's own name for itself ("Deutsch", not "German") — what belongs in a
 * language picker, since someone who needs the German option cannot necessarily read
 * the word "German". Falls back to the raw tag where `Intl.DisplayNames` has no entry.
 */
export function localeLabel(tag: string): string {
  try {
    const names = new Intl.DisplayNames([tag], { type: "language" });
    const label = names.of(tag);
    if (label === undefined || label.toLowerCase() === tag.toLowerCase()) return tag;
    // Endonyms arrive lowercase in several languages (français, español); a picker
    // reads better with them capitalised, and toLocaleUpperCase respects the locale.
    return label.charAt(0).toLocaleUpperCase(tag) + label.slice(1);
  } catch {
    return tag;
  }
}
