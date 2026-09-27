// apps/server/app/hydrate/split.ts
import type { LocaleContext } from "@genui/i18n";
import type { CanonicalDataShape, HydrateRequest, HydrationResponse } from "@genui/shared";
import type { Experience, Finding } from "@loom-ui/core";
import {
  type ArgumentHook,
  type DriftReport,
  type HandleLoadRequest,
  type HandleLoadResult,
  type LoadParams,
  type TransientInvoker,
  serveHandles,
} from "@loom-ui/hydration";
import { adaptiveGranularity } from "../compose/manifest";
import { resolveRange } from "../compose/timeRange";
import { catalogFor } from "../experience/catalog";
import { namedReshapers } from "../experience/reshapers";
import { type ContextRequirements, localeContextArgs, needsLocaleContext } from "../mcp/context";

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
/** Merge dashboard then widget params; a blank (from EITHER level, the widget's winning) drops the key so the baked default applies. */
function merged(...levels: Raw[]): LoadParams {
  const all: Raw = Object.assign({}, ...levels);
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== BLANK)) as LoadParams;
}

const PAST_TOKEN = /^\$now-\d+[hdw]$/;
/**
 * The picked window as params, per provider: every overridable argument whose DECLARED value is
 * a relative-time token takes the window's end (`$now`) or start (`$now-N…`), whatever it is
 * called — resolveParams' rule, which rewrote the tokens, not the names.
 */
function windowParams(
  exp: Experience,
  handle: string,
  range: { fromIso: string; toIso: string } | undefined
): Raw {
  const spec = range === undefined ? undefined : exp.providers[handle];
  if (spec === undefined || range === undefined) return {};
  const out: Raw = {};
  for (const step of spec.executionGraph)
    for (const name of step.overridable ?? []) {
      const v = step.arguments[name];
      if (v === "$now") out[name] = range.toIso;
      else if (typeof v === "string" && PAST_TOKEN.test(v)) out[name] = range.fromIso;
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
      params: merged(dashboard, windowParams(exp, r.opaqueHandle, range), sanitize(r.params)),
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
  onFinding?: (handle: string, finding: Finding) => void;
}
export interface ServedDashboard {
  results: HandleLoadResult[];
  drifts: DriftReport[];
  /** A reshape failure carries no DriftRecord; the head treats it as a repair trigger (spec §3.4). */
  reshapeFailures: { handle: string; finding: Finding }[];
}

export async function serveDashboard(input: ServeDashboardInput): Promise<ServedDashboard> {
  const { requests, range } = requestsOf(input.experience, input.body, input.now);
  const drifts: DriftReport[] = [];
  const reshapeFailures: ServedDashboard["reshapeFailures"] = [];
  const results = await serveHandles(input.experience, requests, {
    invoker: input.invoker,
    now: input.now.getTime(),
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
      if (res === undefined || res.state !== "ready")
        return {
          ...base,
          status: "ERROR" as const,
          error: res?.finding.message ?? "unknown handle",
        };
      return {
        ...base,
        status: repaired.has(r.opaqueHandle) ? ("REPAIRED" as const) : ("SUCCESS" as const),
        data: res.value as CanonicalDataShape,
      };
    }),
  };
}
