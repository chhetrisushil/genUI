import type { Blueprint } from "@loomwork/blueprint-runtime";
import { expect, test } from "@playwright/test";
import { flattenWidgets, handleOf } from "../../apps/server/app/experience/blueprintWidgets";

// Localization of GENERATED dashboard content — the half with no catalogue.
//
// A dashboard's titles, notes and measure names are written by a model at runtime,
// so they can never be handed to a translation team in advance. The server projects
// them at READ time instead. These assert that projection over a real generated
// dashboard, and — just as important — that it stops where the DATA starts.
//
// The locale is `zz`, an unassigned code the server boot writes a PARTIAL stand-in
// catalogue for (see e2e/boot-server.ts). Partial on purpose: the strings it omits
// are what prove an untranslated one falls back to its English self rather than
// going blank — which is the whole behaviour of a catalogue-only lookup.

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
  // The API carries no `layout` any more (6.3 D1a): the page's words are the compiled Blueprint's.
  const body = (await res.json()) as { blueprint?: Blueprint; layout?: unknown };
  expect(body.layout, "GET /api/dashboards/:id carries no layout").toBeUndefined();
  const blueprint = body.blueprint as Blueprint;
  return {
    title: blueprint.title,
    components: flattenWidgets(blueprint).map(({ widget }) => ({
      id: widget.id,
      ...(widget.title !== undefined && { title: widget.title }),
      ...(handleOf(widget) !== undefined && { opaqueHandle: handleOf(widget) as string }),
    })),
  };
};

test("a generated dashboard's own words are translated on read", async ({ request }) => {
  const { token, dashboardId } = await generate(request);

  const english = await layoutOf(request, token, dashboardId);
  expect(english.title).toBe("Sales & Inventory Overview");

  const translated = await layoutOf(request, token, dashboardId, "zz");
  const titles = translated.components.map((c) => c.title);

  // In the catalogue → the translated text.
  expect(translated.title).toBe("[human] Verkaufs- und Bestandsübersicht");
  expect(titles).toContain("[human] Umsatz (30T)");

  // Absent from it → the English source, not a blank and not a machine guess.
  expect(titles).toContain("Top-seller stock health");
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

  // BOTH lookup paths, on one page. "Product" resolves through the English text
  // and "SKU" through its minted key `data.sku` — the scheme `i18n:spec` hands
  // a translator and a returned locale file is keyed by.
  //
  // This is the assertion that was missing when the renderer looked up English
  // text while the spec handed out minted keys: every fixture in the suite was
  // English-keyed, so a locale file produced exactly as instructed resolved
  // nothing and every test stayed green.
  expect(table?.columns).toContain("[human] Artikelnummer");
  expect(table?.columns).toContain("[human] Lager");

  // And a column NOT in the fixture comes back as its own English, which is
  // what makes the two above mean something.
  expect(table?.columns).toContain("Region");
  // The row that HOLDS it, not row 0. The finder above matches a table where
  // some row contains "SKU-ALPHA"; asserting on the first row additionally
  // assumed an ordering the query never promised, so a change in the seeded
  // data made this fail while the behaviour under test was fine.
  const row = table?.rows.find((r) => r.includes("SKU-ALPHA"));
  expect(row).toBeDefined();
  expect(row).toContain("SKU-ALPHA");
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
  // A login-free visitor is served the compiled wire alone (no legacy layout, slice 6.2 R1): the
  // dashboard's title and the page's title are translated by the compile.
  const served = (await page.json()) as {
    layout?: unknown;
    title: string;
    dashboard: { title: string };
  };
  expect(served.layout).toBeUndefined();
  expect(served.dashboard.title).toBe("[human] Verkaufs- und Bestandsübersicht");
  expect(served.title).toBe(served.dashboard.title);
});
