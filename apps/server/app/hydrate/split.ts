// apps/server/app/hydrate/split.ts
import type { LocaleContext } from "@genui/i18n";
import type { CanonicalDataShape, HydrateRequest, HydrationResponse } from "@genui/shared";
import { hydrationErrorText } from "@genui/shared";
import type { ContentRefTable, Experience, Finding } from "@loomwork/ui-core";
import {
  type ArgumentHook,
  type DriftReport,
  type HandleLoadRequest,
  type HandleLoadResult,
  type LoadParams,
  type TransientInvoker,
  serveHandles,
} from "@loomwork/ui-hydration";
import { resolveRange } from "../compose/timeRange";
import { catalogFor } from "../experience/catalog";
import { namedReshapers } from "../experience/reshapers";
import { type ContextRequirements, localeContextArgs, needsLocaleContext } from "../mcp/context";
import { adaptiveGranularity } from "./timeTokens";

// ── The /api/hydrate wire, answered by loom-ui's serveHandles ────────────────
// The body keeps its shape (the client's filters and controls journeys assert it): a batch of
// {componentId, opaqueHandle, priority, params?} plus a dashboard-level `timeRange` and
// `params`. Each becomes a HandleLoadRequest whose params are the dashboard's, then the
// window as from/to, then the widget's own — loom-ui applies them only to the arguments the
// provider declared overridable, and refuses anything templated. genUI's own rules — the
// viewer as `__user`, locale context for tools that asked, the granularity that follows an
// overridden window — are the argument hook, the host's last word before each call.

/** genUI's CONCURRENCY = 4 bounded one hydrate call; a call is one batch here (Decision 8). */
export const CALLS_PER_BATCH = 4;

export function genuiArgumentHook(
  viewerId: string,
  locale: LocaleContext | undefined,
  toolContext?: (toolName: string) => ContextRequirements | undefined,
  range?: { fromIso: string; toIso: string }
): ArgumentHook {
  return (args, ctx) => {
    const out: Record<string, unknown> = { ...args, __user: viewerId };
    const req = locale !== undefined ? toolContext?.(ctx.toolName) : undefined;
    if (locale !== undefined && req !== undefined && needsLocaleContext(req))
      Object.assign(out, localeContextArgs(req, locale));
    // The picker overrode the window and this tool buckets by granularity: re-derive the bucket
    // for the new span, exactly as resolveParams did (whatever the window arguments are called).
    if (range !== undefined && typeof out.granularity === "string")
      out.granularity = adaptiveGranularity(range.fromIso, range.toIso);
    return out;
  };
}

const MAX_KEYS = 24;
/** A blank filter value ("All"): the widget's baked default applies — resolveParams' rule. */
const BLANK = Symbol("blank");
type Raw = Record<string, unknown>;
function sanitize(params: unknown): Raw {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return {};
  const out: Raw = {};
  for (const [key, value] of Object.entries(params as Raw).slice(0, MAX_KEYS)) {
    if (!/^\w+$/.test(key) || key === "__user") continue;
    if (typeof value === "string") out[key] = value === "" ? BLANK : value.slice(0, 200);
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "number") {
      if (Number.isFinite(value)) out[key] = value;
    } else if (Array.isArray(value)) {
      const list = value
        .filter((v): v is string => typeof v === "string")
        .slice(0, 50)
        .map((v) => v.slice(0, 200));
      out[key] = list.length > 0 ? list : BLANK;
    }
  }
  return out;
}
/**
 * The load's params, in legacy `resolveParams`' precedence: the picked window first (it rewrote
 * the baked tokens), then the dashboard's overrides with the widget's layered over them — so an
 * override of the same name beats the window. A blank override (from either level, the widget's
 * winning) is ignored: whatever was there before it — the window, else the baked default — applies.
 */
function merged(window: Raw, dashboard: Raw, widget: Raw): LoadParams {
  const out: Raw = { ...window };
  for (const [key, value] of Object.entries({ ...dashboard, ...widget }))
    if (value !== BLANK) out[key] = value;
  return out as LoadParams;
}

const PAST_TOKEN = /^\$now-\d+[hdw]$/;
type Range = { fromIso: string; toIso: string };
/** A declared value with its window tokens rewritten, recursing as `resolveParams` did; `changed` iff any was. */
function rewriteWindow(v: unknown, range: Range): { value: unknown; changed: boolean } {
  if (typeof v === "string") {
    if (v === "$now") return { value: range.toIso, changed: true };
    if (PAST_TOKEN.test(v)) return { value: range.fromIso, changed: true };
    return { value: v, changed: false };
  }
  if (Array.isArray(v)) {
    const parts = v.map((x) => rewriteWindow(x, range));
    return { value: parts.map((p) => p.value), changed: parts.some((p) => p.changed) };
  }
  if (v !== null && typeof v === "object") {
    let changed = false;
    // Entries into a fresh object via fromEntries: a `__proto__` key stays an own key.
    const value = Object.fromEntries(
      Object.entries(v).map(([k, x]) => {
        const r = rewriteWindow(x, range);
        changed ||= r.changed;
        return [k, r.value];
      })
    );
    return { value, changed };
  }
  return { value: v, changed: false };
}

/**
 * The picked window as params, per provider: every overridable argument whose DECLARED value is,
 * or contains at any depth, a relative-time token takes that value with `$now` rewritten to the
 * window's end and `$now-N…` to its start, whatever it is called — resolveParams' rule, which
 * rewrote the tokens, not the names. (An argument that is also fed by a `{{steps.…}}` template is
 * not overridable, so a token nested beside a template is not rewritten; the converter excludes it.)
 */
function windowParams(exp: Experience, handle: string, range: Range | undefined): Raw {
  if (range === undefined || !Object.hasOwn(exp.providers, handle)) return {};
  const out: Raw = {};
  for (const step of exp.providers[handle].executionGraph)
    for (const name of step.overridable ?? []) {
      if (!Object.hasOwn(step.arguments, name) || Object.hasOwn(out, name)) continue;
      const r = rewriteWindow(step.arguments[name], range);
      if (r.changed) out[name] = r.value;
    }
  return out;
}

export function requestsOf(
  exp: Experience,
  body: Pick<HydrateRequest, "requests" | "timeRange" | "params">,
  now: Date
): {
  requests: HandleLoadRequest[];
  unknown: string[];
  range?: { fromIso: string; toIso: string };
} {
  const range = resolveRange(body.timeRange, now);
  const dashboard = sanitize(body.params);
  const unknown: string[] = [];
  const requests = body.requests.map((r) => {
    if (!Object.hasOwn(exp.providers, r.opaqueHandle)) unknown.push(r.opaqueHandle);
    return {
      experienceId: exp.experienceId,
      versionHash: exp.versionHash,
      handle: r.opaqueHandle,
      params: merged(windowParams(exp, r.opaqueHandle, range), dashboard, sanitize(r.params)),
    };
  });
  return { requests, unknown, ...(range !== undefined && { range }) };
}

export interface ServeDashboardInput {
  experience: Experience;
  ownerId: string;
  viewerId: string;
  locale?: LocaleContext;
  body: Pick<HydrateRequest, "requests" | "timeRange" | "params">;
  readOnly: boolean;
  invoker: TransientInvoker;
  now: Date;
  toolContext?: (toolName: string) => ContextRequirements | undefined;
  /** The marked content-reference tool arguments (loom-ui U9b), from the tools' input schemas; `"none"` only where there are no tools. */
  contentRefArgs: ContentRefTable | "none";
  onFinding?: (handle: string, finding: Finding) => void;
}
export interface ServedDashboard {
  results: HandleLoadResult[];
  drifts: DriftReport[];
  /**
   * Every `reshape-*` error finding. An output-caused one ALSO arrives as a drift record (loom-ui
   * G11), which is what the head repairs from; one no output caused (a wall-clock limit, a
   * missing script) is only here, for the log — it is not a repair trigger.
   */
  reshapeFailures: { handle: string; finding: Finding }[];
}

export async function serveDashboard(input: ServeDashboardInput): Promise<ServedDashboard> {
  const { requests, range } = requestsOf(input.experience, input.body, input.now);
  const drifts: DriftReport[] = [];
  const reshapeFailures: ServedDashboard["reshapeFailures"] = [];
  const results = await serveHandles(input.experience, requests, {
    invoker: input.invoker,
    now: input.now.getTime(),
    contentRefArgs: input.contentRefArgs,
    outputKinds: { catalog: catalogFor(input.ownerId), surface: "web" },
    reshapers: namedReshapers,
    argumentHook: genuiArgumentHook(input.viewerId, input.locale, input.toolContext, range),
    inputDrift: input.readOnly ? "report-and-proceed" : "report",
    captureSample: !input.readOnly,
    principalId: input.viewerId,
    maxConcurrentCalls: CALLS_PER_BATCH,
    onDrift: (r) => drifts.push(r),
    onFinding: (handle, finding) => {
      input.onFinding?.(handle, finding);
      if (!input.readOnly && finding.severity === "error" && finding.code.startsWith("reshape-"))
        reshapeFailures.push({ handle, finding });
    },
  });
  return { results, drifts, reshapeFailures };
}

export function toHydrationResponse(
  body: HydrateRequest,
  served: ServedDashboard,
  repaired: ReadonlySet<string>
): HydrationResponse {
  return {
    batchId: body.batchId,
    results: body.requests.map((r, i) => {
      const res = served.results[i];
      const base = { componentId: r.componentId, opaqueHandle: r.opaqueHandle };
      // No upstream rows (Decision 18, gap G5): a no-data widget, never an error; nothing else crosses.
      if (res?.state === "empty") return { ...base, status: "EMPTY" as const };
      if (res === undefined || res.state !== "ready") {
        // The PUBLIC finding code crosses; the text is genUI's catalogue key for it (the route
        // renders it in the reader's language) — never loom-ui's English with a handle prefix.
        const errorCode = res?.finding.code ?? "unknown-handle";
        return {
          ...base,
          status: "ERROR" as const,
          errorCode,
          error: hydrationErrorText(errorCode),
        };
      }
      return {
        ...base,
        status: repaired.has(r.opaqueHandle) ? ("REPAIRED" as const) : ("SUCCESS" as const),
        data: res.value as CanonicalDataShape,
      };
    }),
  };
}
