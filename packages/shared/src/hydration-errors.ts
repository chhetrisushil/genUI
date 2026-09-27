import { msg } from "@genui/i18n";

// ── What a viewer reads when a widget cannot be served ────────────────────────────────────
// The server answers a failed handle with loom-ui's PUBLIC finding code (`errorCode`) — never
// a node, step, tool, script or argument — and every surface renders the text for that code
// through its own catalogue (`hydrationErrorText` is the English key). A drift that is waiting
// for a repair reads neutrally: it is not the viewer's fault and names nothing behind it.

const UNAVAILABLE = msg("This widget's data is temporarily unavailable");
const NOT_LOADED = msg("This widget could not be loaded");

const TEXT: Readonly<Record<string, string>> = {
  "schema-drift": UNAVAILABLE,
  "output-shape-drift": UNAVAILABLE,
  "output-shape-unhashable": UNAVAILABLE,
  "output-contract-drift": UNAVAILABLE,
  "output-contract-unbound": UNAVAILABLE,
  "reshape-unregistered": UNAVAILABLE,
  "upstream-empty": msg("No data"),
  "invalid-params": msg("The filters for this widget were refused"),
  "invalid-time-token": msg("The filters for this widget were refused"),
  aborted: msg("The load was cancelled"),
  "invalid-request": NOT_LOADED,
  "version-mismatch": msg("This dashboard changed — reload to see the latest version"),
  "invalid-handle": msg("This widget is not part of this dashboard"),
  "unknown-handle": msg("This widget is not part of this dashboard"),
  "batch-too-large": NOT_LOADED,
  "tree-too-deep": msg("This dashboard cannot be displayed"),
  "hydration-internal": NOT_LOADED,
  "load-failed": NOT_LOADED,
  "provider-failed": NOT_LOADED,
};

/** The English catalogue key for a public hydration finding code (render it with `t`). */
export function hydrationErrorText(code: string | undefined): string {
  if (code === undefined) return NOT_LOADED;
  if (Object.hasOwn(TEXT, code)) return TEXT[code] as string;
  if (code.startsWith("tool-")) return msg("This widget's data source did not answer");
  if (code.startsWith("reshape-")) return UNAVAILABLE;
  return NOT_LOADED;
}

/** A widget's error in the reader's language: by its public code when it has one; otherwise
 * the server's text without loom-ui's `handle "…": ` prefix (an opaque id, never for a reader). */
export function hydrationErrorFor(
  result: { errorCode?: string; error?: string },
  t: (key: string) => string
): string {
  if (result.errorCode !== undefined) return t(hydrationErrorText(result.errorCode));
  const raw = result.error ?? "";
  const bare = raw.replace(/^handle "(?:[^"\\]|\\.)*": /, "");
  return bare === "" ? t(NOT_LOADED) : bare;
}
