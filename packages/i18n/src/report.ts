import { i18n } from "./browser.js";
import { onSemanticFormatIssue } from "./semantic.js";

// ── Reporting localization gaps the server cannot see ────────────────────────
//
// PRD §19, §45. The server sees the misses in what it PROJECTS. It cannot see
// what happens after the page loads: a chrome string with no catalogue entry, a
// value the browser's Intl refused to format, a locale whose file failed to
// fetch. Those only exist in the reader's browser, and a missing translation has
// no visible symptom — the reader gets English and never files a bug.
//
// Deliberately cheap and lossy:
//
//   * deduplicated in-page, so a string rendered in a hundred rows reports once
//   * batched and flushed on an idle timer, never per occurrence
//   * sent with `sendBeacon` where available, so a flush at page-hide is not
//     cancelled by the navigation
//   * capped, and dropped rather than queued without bound
//
// Losing a report is fine. Every one of these is a duplicate of something the
// next reader will hit again, and the point is the SET of gaps, not a count of
// them. What is not fine is slowing down a render to collect one.

export interface ClientLocalizationReport {
  locale: string;
  events: {
    kind: "key_missing" | "invalid_message" | "format_error" | "resource_unavailable";
    key?: string;
    detail?: string;
  }[];
}

const FLUSH_DELAY_MS = 5_000;
/** Distinct gaps held before new ones are dropped. */
const MAX_PENDING = 200;

const seen = new Set<string>();
let pending: ClientLocalizationReport["events"] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let endpoint = "/api/observability/localization";
let started = false;

/** Point the reporter at a different origin (an embedded page's host). */
export function setLocalizationReportEndpoint(url: string): void {
  endpoint = url;
}

function note(event: ClientLocalizationReport["events"][number]): void {
  try {
    const id = `${event.kind}|${event.key ?? ""}`;
    if (seen.has(id)) return;
    if (pending.length >= MAX_PENDING) return;
    seen.add(id);
    pending.push(event);
    schedule();
  } catch {
    // Reporting a problem must never become a second problem.
  }
}

function schedule(): void {
  if (timer !== undefined) return;
  timer = setTimeout(() => {
    timer = undefined;
    void flush();
  }, FLUSH_DELAY_MS);
  // Node's timers keep the process alive; a reporter should not.
  (timer as unknown as { unref?: () => void }).unref?.();
}

/** Send what has accumulated. Safe to call at any time, including page-hide. */
export function flush(): void {
  if (pending.length === 0) return;
  const body = JSON.stringify({ locale: i18n.locale, events: pending });
  pending = [];
  try {
    // `sendBeacon` survives the navigation that a page-hide flush races with;
    // fetch with keepalive is the fallback, and a plain fetch after that.
    const beacon = navigator.sendBeacon?.bind(navigator);
    if (beacon?.(endpoint, new Blob([body], { type: "application/json" })) === true) return;
    void fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => {
      // The gap is still real; the next reader will report it again.
    });
  } catch {
    /* no navigator/fetch (tests, workers) */
  }
}

/**
 * Start reporting. Idempotent, and a no-op outside a browser.
 *
 * Called once at startup: it subscribes to the two places a client-side gap can
 * surface — the message catalogue and the semantic formatter.
 */
export function startLocalizationReporting(): void {
  if (started) return;
  started = true;

  i18n.observe((issue) => {
    note(
      issue.kind === "missing"
        ? { kind: "key_missing", key: issue.message }
        : { kind: "invalid_message", key: issue.message }
    );
  });

  onSemanticFormatIssue((issue) => {
    note({ kind: "format_error", detail: `${issue.semanticType}: ${issue.reason}` });
  });

  try {
    // `visibilitychange` rather than `unload`: the latter is unreliable on mobile
    // and blocks the back/forward cache.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  } catch {
    /* no DOM */
  }
}

/** Test seam. */
export function resetLocalizationReporting(): void {
  seen.clear();
  pending = [];
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  started = false;
}
