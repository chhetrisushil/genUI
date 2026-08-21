import type { LocaleContext } from "@genui/i18n";

// ── Locale context for a tool that asked for it ──────────────────────────────
//
// PRD §24. A tool MAY declare that its result depends on who is reading, and
// genUI passes that context in — the same way the viewer's identity already
// rides along as `__user`: injected per call, never stored on the node, and only
// where the tool said it needs it.
//
// ── The distinction §24 draws, and why it is load-bearing ────────────────────
//
// Three different things get called "localization" and only two of them belong
// to a tool:
//
//   PRESENTATION    "Revenue" → "Umsatz"
//                   OURS. A tool must never be asked to translate a label. It
//                   would put language inside the DATA, where no catalogue can
//                   reach it, no translator can review it, and the result is
//                   whatever the backend happened to store. This is the whole
//                   reason the rest of this subsystem exists.
//
//   DATA            reporting in EUR rather than USD
//                   THE TOOL'S. Converting currency is a business decision with
//                   a rate and a date attached; a renderer cannot invent one.
//
//   REGIONAL        German customers rather than US customers
//                   THE TOOL'S. A filter over what is returned, not over how it
//                   looks.
//
// So this passes CONTEXT (locale, timezone, currency) and never an instruction.
// A tool receiving `__locale: "de-DE"` may choose different rows or a different
// currency; it is not being asked for German words, and nothing here would use
// them if it returned any — the projection translates from the catalogue.

/** What a tool says it needs about the reader (PRD §24). */
export interface ContextRequirements {
  locale?: boolean;
  timezone?: boolean;
  currency?: boolean;
}

/** The argument names a tool declares to receive each piece of context. */
const CONTEXT_ARGS = {
  locale: "__locale",
  timezone: "__timezone",
  currency: "__currency",
} as const;

/**
 * Read a tool's declared requirements from its input schema.
 *
 * Two spellings are accepted, because both are things a tool author reaches for:
 * an explicit `x-genui-context` extension, or simply declaring `__locale` as a
 * property. The second matters — a tool that declares the argument obviously
 * wants it, and requiring a second declaration to say so again is the kind of
 * redundancy that ends in one of them being wrong.
 */
export function contextRequirementsOf(inputSchema: unknown): ContextRequirements {
  if (inputSchema === null || typeof inputSchema !== "object") return {};
  const schema = inputSchema as Record<string, unknown>;

  const declared = schema["x-genui-context"];
  const explicit: ContextRequirements =
    declared !== null && typeof declared === "object" ? (declared as ContextRequirements) : {};

  const properties =
    schema.properties !== null && typeof schema.properties === "object"
      ? (schema.properties as Record<string, unknown>)
      : {};

  const out: ContextRequirements = {};
  for (const [key, arg] of Object.entries(CONTEXT_ARGS)) {
    const wanted =
      explicit[key as keyof ContextRequirements] === true || Object.hasOwn(properties, arg);
    if (wanted) out[key as keyof ContextRequirements] = true;
  }
  return out;
}

/**
 * The arguments to inject for a tool with these requirements.
 *
 * Only what was asked for. A tool that never mentioned locale does not suddenly
 * receive one: an argument a schema does not declare is, for a strict schema, an
 * error — and silently widening every call is how a hydration starts failing for
 * reasons nobody can trace back to a localization change.
 */
export function localeContextArgs(
  requirements: ContextRequirements,
  ctx: LocaleContext
): Record<string, string> {
  const args: Record<string, string> = {};
  if (requirements.locale === true) args[CONTEXT_ARGS.locale] = ctx.locale;
  if (requirements.timezone === true) args[CONTEXT_ARGS.timezone] = ctx.timezone;
  // A reader's currency is genuinely optional — most contexts have none, and
  // sending "undefined" would be worse than sending nothing.
  if (requirements.currency === true && ctx.currency !== undefined) {
    args[CONTEXT_ARGS.currency] = ctx.currency;
  }
  return args;
}

/** True when a tool asked for anything at all — lets callers skip the work. */
export function needsLocaleContext(requirements: ContextRequirements): boolean {
  return (
    requirements.locale === true || requirements.timezone === true || requirements.currency === true
  );
}
