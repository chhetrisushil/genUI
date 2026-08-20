import { SOURCE_LOCALE } from "@genui/i18n";
import type { CanonicalDataShape, TranslatableText } from "@genui/shared";
import { collectBlueprintText, collectDataText, collectLayoutText } from "@genui/shared";
import { serverI18n } from "../i18n";
import { resolveTranslations } from "./translate";

// ── Translating a page before anyone asks for it ─────────────────────────────
//
// Content localization is lazy: the first viewer of a page in a new language waits
// on one model call, and everyone after them hits the cache. That is the right
// default — it costs nothing for locales nobody opens — but it puts the latency on
// a person, and specifically on the first person, who is often a customer.
//
// PUBLISHING is the moment that becomes avoidable. It is deliberate, infrequent,
// and it is exactly when the author declares "this is what people will now read".
// So a publish warms the cache for the supported locales in the background, and by
// the time a link is shared the wait is already paid.
//
// Deliberately fire-and-forget: warming must never slow a publish down, and never
// fail one. A publish whose warm did not happen is not broken — it is a page whose
// first viewer pays what they would have paid anyway.

/**
 * Locales to warm.
 *
 * Unset, the sensible default: every locale the deployment supports, since those
 * are exactly the ones a viewer can select. `GENUI_PREWARM_LOCALES=de,fr` narrows
 * it when only some are worth paying for ahead of time, and `off` disables warming
 * entirely, leaving the lazy path to do its job.
 */
export function prewarmLocales(): string[] {
  const configured = (process.env.GENUI_PREWARM_LOCALES ?? "").trim();
  if (configured.toLowerCase() === "off" || configured.toLowerCase() === "none") return [];
  const wanted =
    configured === ""
      ? serverI18n.available()
      : configured
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "");
  // English is the source text, so there is nothing to warm for it. Variants are
  // dropped for the same reason the resolver refuses to spend a model call on them.
  return wanted.filter((l) => l.toLowerCase().split("-")[0] !== SOURCE_LOCALE);
}

/**
 * Warming runs one job at a time, with a short queue.
 *
 * A publish is user-paced, but a scripted migration republishing a hundred
 * dashboards is not — and each job is several model calls. Serialising keeps that
 * burst from becoming a thundering herd against the model provider, and the cap
 * makes the backlog shed rather than grow without bound. Dropping a warm is
 * harmless by construction: the lazy path still covers that page.
 */
const MAX_QUEUED = 32;
let queued = 0;
let chain: Promise<void> = Promise.resolve();

function enqueue(label: string, job: () => Promise<void>): void {
  if (queued >= MAX_QUEUED) {
    console.warn(
      `[i18n] pre-warm queue full — skipping ${label} (it will translate on first view)`
    );
    return;
  }
  queued++;
  chain = chain
    .then(job)
    .catch((err) => console.warn(`[i18n] pre-warm failed for ${label}`, err))
    .finally(() => {
      queued--;
    });
}

/** Resolve `items` in every warm locale, sequentially. Errors are contained. */
async function warm(label: string, items: TranslatableText[], locales: string[]): Promise<void> {
  if (items.length === 0 || locales.length === 0) return;
  const started = Date.now();
  for (const locale of locales) {
    // resolveTranslations checks the catalogue and the cache first, so re-publishing
    // an unchanged page costs nothing — only genuinely new words reach the model.
    await resolveTranslations(items, locale);
  }
  console.log(
    `[i18n] pre-warmed ${items.length} string(s) of ${label} into ${locales.join(", ")} in ${Date.now() - started}ms`
  );
}

/** The strings a first viewer of this page would need translated. */
function pageText(
  layoutText: TranslatableText[],
  data: Record<string, CanonicalDataShape | undefined>
): TranslatableText[] {
  // Deduped across both halves by the collectors; a measure name that is also a
  // widget title is one string to translate, not two.
  const seen = new Map<string, TranslatableText>();
  for (const item of [...layoutText, ...collectDataText(data)]) {
    const previous = seen.get(item.text);
    if (previous === undefined || (previous.origin === "authored" && item.origin === "data")) {
      seen.set(item.text, item);
    }
  }
  return [...seen.values()];
}

/**
 * Warm a published studio dashboard.
 *
 * Hydrates once and reuses the result across every locale — the data fetch is the
 * expensive part and it does not vary by language.
 */
export function prewarmPublishedDashboard(input: {
  dashboardId: string;
  checkpointId: string;
  publisherId: string;
}): void {
  const locales = prewarmLocales();
  if (locales.length === 0) return;
  enqueue(`dashboard ${input.dashboardId}`, async () => {
    // Imported lazily: services/dashboards imports a great deal of the app, and a
    // module-level edge from here would drag it into every importer of this file.
    const store = await import("../store/dashboards");
    const svc = await import("./dashboards");
    const checkpoint = await store.getCheckpoint(input.checkpointId);
    if (checkpoint === undefined) return;

    // Hydration is best-effort: a page whose data source is down is still worth
    // warming for its titles, which are the bulk of what a viewer reads.
    let data: Record<string, CanonicalDataShape> = {};
    try {
      data = await svc.hydrateAll(checkpoint, input.publisherId);
    } catch (err) {
      console.warn(`[i18n] pre-warm could not hydrate ${input.dashboardId}`, err);
    }
    await warm(
      `dashboard ${input.dashboardId}`,
      pageText(collectLayoutText(checkpoint.layout), data),
      locales
    );
  });
}

/**
 * Warm a blueprint version that has just become production (promote or rollback).
 *
 * A rollback matters as much as a promote: it changes what the public link serves,
 * and the version it moves BACK to may never have been the production one before.
 */
export function prewarmProductionBlueprint(input: {
  blueprintId: string;
  versionHash: string;
  publisherId: string;
}): void {
  const locales = prewarmLocales();
  if (locales.length === 0) return;
  enqueue(`blueprint ${input.blueprintId}@${input.versionHash.slice(0, 8)}`, async () => {
    const blueprints = await import("../store/blueprints");
    const { hydrateBlueprint } = await import("./hydrate");
    const version = await blueprints.getVersion(input.versionHash);
    if (!version) return;

    let data: Record<string, CanonicalDataShape> = {};
    try {
      data = (
        await hydrateBlueprint({
          versionHash: input.versionHash,
          principal: input.publisherId,
        })
      ).data;
    } catch (err) {
      console.warn(`[i18n] pre-warm could not hydrate blueprint ${input.blueprintId}`, err);
    }
    await warm(
      `blueprint ${input.blueprintId}`,
      pageText(collectBlueprintText(version.layout), data),
      locales
    );
  });
}

/** Resolves once every queued warm has settled. For tests. */
export function prewarmIdle(): Promise<void> {
  return chain;
}
