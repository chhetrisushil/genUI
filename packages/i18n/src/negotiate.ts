// BCP-47 locale matching. Kept deliberately small: we match language + region and
// fall back by truncating subtags, which is what a catalogue keyed by file name
// (`de.json`, `pt-BR.json`) can actually serve.

/** The locale every message key is written in, and the last fallback for everything. */
export const SOURCE_LOCALE = "en";

/** Lowercased, hyphen-separated. `de_AT` and `DE-at` both become `de-at`. */
function canonical(tag: string): string {
  return tag.trim().replace(/_/g, "-").toLowerCase();
}

/**
 * `pt-BR` → `["pt-br", "pt"]`. The chain a single requested tag will accept, most
 * specific first.
 */
export function fallbackChain(tag: string): string[] {
  const parts = canonical(tag).split("-").filter(Boolean);
  const chain: string[] = [];
  for (let n = parts.length; n > 0; n--) chain.push(parts.slice(0, n).join("-"));
  return chain;
}

/**
 * Pick the best available locale for a preference list.
 *
 * `preferred` is in descending priority (navigator.languages, or a parsed
 * Accept-Language). Every preference is tried at full specificity before any is
 * truncated, so a user asking for `["de-AT", "fr"]` against `["de", "fr"]` gets
 * `fr` only if `de` is genuinely unavailable — matching how browsers negotiate.
 *
 * Returns the tag *as spelled in `available`*, so the caller can use it as a
 * catalogue file name directly. Falls back to the source locale.
 */
export function negotiateLocale(
  preferred: readonly string[],
  available: readonly string[]
): string {
  const byCanonical = new Map(available.map((tag) => [canonical(tag), tag]));

  // Pass 1: exact matches, honouring the caller's priority order.
  for (const want of preferred) {
    const hit = byCanonical.get(canonical(want));
    if (hit !== undefined) return hit;
  }
  // Pass 2: truncate subtags (de-AT → de), still in priority order.
  for (const want of preferred) {
    for (const step of fallbackChain(want)) {
      const hit = byCanonical.get(step);
      if (hit !== undefined) return hit;
    }
  }
  // Pass 3: a requested language matches a *more* specific available one — asking
  // for `pt` when only `pt-BR` ships is better served by pt-BR than by English.
  for (const want of preferred) {
    const base = canonical(want).split("-")[0];
    for (const tag of available) {
      if (canonical(tag).split("-")[0] === base) return tag;
    }
  }
  return byCanonical.get(SOURCE_LOCALE) ?? SOURCE_LOCALE;
}

/**
 * Parse an HTTP `Accept-Language` header into a preference list, highest q first.
 * Unparseable input yields an empty list rather than throwing — a malformed header
 * from the open internet must not fail a request.
 */
export function parseAcceptLanguage(header: string | undefined | null): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params
        .map((p) => /^\s*q\s*=\s*([\d.]+)\s*$/.exec(p))
        .find((m): m is RegExpExecArray => m !== null);
      const weight = q === undefined ? 1 : Number.parseFloat(q[1]);
      return { tag: tag.trim(), weight: Number.isFinite(weight) ? weight : 0 };
    })
    .filter((e) => e.tag !== "" && e.tag !== "*" && e.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .map((e) => e.tag);
}
