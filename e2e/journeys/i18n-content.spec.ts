import { expect, test } from "@playwright/test";

// Localization of GENERATED dashboard content — the half with no catalogue.
//
// A dashboard's titles, notes and measure names are written by a model at runtime,
// so they can never be handed to a translation team in advance. The server projects
// them at READ time instead. These assert that projection over a real generated
// dashboard, and — just as important — that it stops where the DATA starts.
//
// Two locales, one per tier, so precedence is observable:
//   `zz`  has a PARTIAL stand-in catalogue (e2e/global-setup.ts) whose values are
//         prefixed `[human]`.
//   `de`  has no catalogue at all, so it goes through the model tier — which under
//         GENUI_LLM_OFFLINE is the deterministic provider, prefixing `[zz]`/`[de]`.
// A string prefixed `[human]` can only have come from the file; one prefixed with
// the locale can only have come from the model and its cache.

/** Log in and generate the deterministic offline dashboard; returns its id. */
async function generate(request: import("@playwright/test").APIRequestContext): Promise<{
  token: string;
  dashboardId: string;
}> {
  const login = await request.post("/api/auth/login", { data: { userId: "alice" } });
  const { token } = (await login.json()) as { token: string };
  const gen = await request.post("/api/generate", {
    headers: { authorization: `Bearer ${token}` },
    data: { prompt: "sales and inventory overview", requestId: `req_${Date.now()}` },
  });
  const { dashboardId } = (await gen.json()) as { dashboardId: string };
  return { token, dashboardId };
}

type Layout = {
  title: string;
  components: { id: string; title?: string; opaqueHandle?: string }[];
};

const layoutOf = async (
  request: import("@playwright/test").APIRequestContext,
  token: string,
  id: string,
  locale?: string
): Promise<Layout> => {
  const res = await request.get(`/api/dashboards/${id}`, {
    headers: {
      authorization: `Bearer ${token}`,
      ...(locale !== undefined && { "accept-language": locale }),
    },
  });
  return ((await res.json()) as { layout: Layout }).layout;
};

test("a generated dashboard's own words are translated on read", async ({ request }) => {
  const { token, dashboardId } = await generate(request);

  const english = await layoutOf(request, token, dashboardId);
  expect(english.title).toBe("Sales & Inventory Overview");

  const translated = await layoutOf(request, token, dashboardId, "zz");
  const titles = translated.components.map((c) => c.title);

  // In the catalogue → the team's word wins, even though the model tier could
  // also have answered. This is the precedence the whole design turns on.
  expect(translated.title).toBe("[human] Verkaufs- und Bestandsübersicht");
  expect(titles).toContain("[human] Umsatz (30T)");

  // Absent from the catalogue → the machine tier fills it in, rather than the page
  // showing half a translation.
  expect(titles).toContain("[zz] Top-seller stock health");
});

test("the stored dashboard is untouched — every locale is a view of one artifact", async ({
  request,
}) => {
  const { token, dashboardId } = await generate(request);

  await layoutOf(request, token, dashboardId, "zz");
  // Reading in another language must not have rewritten anything: this is what
  // makes the projection safe for content-addressed, saved blueprints.
  const after = await layoutOf(request, token, dashboardId);
  expect(after.title).toBe("Sales & Inventory Overview");
});

test("hydrated measure names translate, and the data underneath does not", async ({ request }) => {
  const { token, dashboardId } = await generate(request);
  const layout = await layoutOf(request, token, dashboardId);
  const requests = layout.components
    .filter((c) => c.opaqueHandle !== undefined)
    .map((c) => ({ componentId: c.id, opaqueHandle: c.opaqueHandle!, priority: "P0" as const }));

  const res = await request.post("/api/hydrate", {
    headers: { authorization: `Bearer ${token}`, "accept-language": "zz" },
    data: { dashboardId, blueprintId: dashboardId, batchId: "e2e", requests },
  });
  const { results } = (await res.json()) as {
    results: { data?: Record<string, unknown> }[];
  };
  const shapes = results.map((r) => r.data).filter((d): d is Record<string, unknown> => !!d);

  const series = shapes.find((d) => d.type === "timeseries") as
    | { series: { label: string }[] }
    | undefined;
  expect(series?.series.map((s) => s.label)).toContain("[human] Umsatz");

  // A bar chart's categories are the GROUP-BY VALUES — region names out of the
  // database. Rewriting them would corrupt the data the chart is about.
  const bars = shapes.find((d) => d.type === "bars") as { bars: { label: string }[] } | undefined;
  expect(bars?.bars.map((b) => b.label)).toContain("Europe, Middle East & Africa");

  // A table's headers are names and translate; its rows are data and do not.
  // Located by a ROW value, precisely because rows are the part that never changes.
  const table = shapes.find(
    (d) =>
      d.type === "table" &&
      (d.rows as (string | number | null)[][]).some((r) => r.includes("SKU-ALPHA"))
  ) as { columns: string[]; rows: (string | number | null)[][] } | undefined;
  expect(table?.columns).toContain("[human] Produkt");
  expect(table?.rows[0]).toContain("SKU-ALPHA");
});

test("a published page renders translated for a login-free visitor", async ({ request }) => {
  const { token, dashboardId } = await generate(request);
  const auth = { authorization: `Bearer ${token}` };

  // A public token is minted only for a page inside an application, so attach it
  // first — the same sequence the console walks a user through.
  const app = (await (
    await request.post("/api/applications", {
      headers: auth,
      data: { name: "i18n content", slug: `i18n-content-${Date.now()}` },
    })
  ).json()) as { id: string };
  await request.patch(`/api/dashboards/${dashboardId}/application`, {
    headers: auth,
    data: { applicationId: app.id },
  });
  const published = await request.post(`/api/dashboards/${dashboardId}/publish`, {
    headers: auth,
  });
  const { publicToken } = (await published.json()) as { publicToken: string };
  expect(publicToken).toBeTruthy();

  // No auth header at all — this is the path an external viewer takes, and the
  // locale comes from their own browser.
  const page = await request.get(`/api/public/pages/${publicToken}`, {
    headers: { "accept-language": "zz" },
  });
  const { layout } = (await page.json()) as { layout: Layout };
  expect(layout.title).toBe("[human] Verkaufs- und Bestandsübersicht");
});

// ── The machine tier ─────────────────────────────────────────────────────────
// `de` has no catalogue file here, so these go all the way through: resolver →
// llm.translate → cache → projection. Under GENUI_LLM_OFFLINE the provider stands
// in for the model and tags each string `[de] …`, which is deliberately not German
// — it proves the path ran without pretending to be a translation.

test("generated text goes through the model tier and is then served from cache", async ({
  request,
}) => {
  const { token, dashboardId } = await generate(request);

  const first = await layoutOf(request, token, dashboardId, "de");
  expect(first.title).toBe("[de] Sales & Inventory Overview");

  // Second read is a cache hit — same answer, and the assertion that matters is
  // that it is STABLE: a per-view model call could return something different.
  const second = await layoutOf(request, token, dashboardId, "de");
  expect(second.title).toBe(first.title);
  expect(second.components.map((c) => c.title)).toEqual(first.components.map((c) => c.title));
});

test("publishing warms the locales, so the first viewer does not pay for it", async ({
  request,
}) => {
  const { token, dashboardId } = await generate(request);
  const auth = { authorization: `Bearer ${token}` };
  const app = (await (
    await request.post("/api/applications", {
      headers: auth,
      data: { name: "prewarm", slug: `prewarm-${Date.now()}` },
    })
  ).json()) as { id: string };
  await request.patch(`/api/dashboards/${dashboardId}/application`, {
    headers: auth,
    data: { applicationId: app.id },
  });

  // Publishing returns immediately; the warm runs behind it.
  const started = Date.now();
  const published = await request.post(`/api/dashboards/${dashboardId}/publish`, { headers: auth });
  expect(published.ok()).toBe(true);
  expect(Date.now() - started).toBeLessThan(5_000);

  const { publicToken } = (await published.json()) as { publicToken: string };
  // The external viewer's first read is already translated. It would be anyway via
  // the lazy path, so what this pins is that warming a page cannot BREAK it —
  // the failure mode worth guarding against is a warm that corrupts the cache.
  await expect
    .poll(
      async () => {
        const res = await request.get(`/api/public/pages/${publicToken}`, {
          headers: { "accept-language": "de" },
        });
        return ((await res.json()) as { layout: Layout }).layout.title;
      },
      { timeout: 15_000 }
    )
    .toBe("[de] Sales & Inventory Overview");
});
