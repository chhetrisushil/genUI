import { expect, test } from "@playwright/test";

// Phase 2: the distributable <genui-page> web component. A host page loads the
// bundle via <script> and mounts the element with a public token — proving an
// external app can embed a published page inline (not just via iframe).

test("<genui-page> renders a published page from a script include", async ({
  page,
  request,
  baseURL,
}) => {
  // Publish a page via the API.
  const bearer = (
    await (await request.post(`${baseURL}/api/auth/login`, { data: { userId: "alice" } })).json()
  ).token as string;
  const auth = { authorization: `Bearer ${bearer}` };
  const gen = await (
    await request.post(`${baseURL}/api/generate`, {
      headers: auth,
      data: { prompt: "sales overview", requestId: `wc-gen-${Date.now()}` },
    })
  ).json();
  const pub = await (
    await request.post(`${baseURL}/api/dashboards/${gen.dashboardId}/publish`, { headers: auth })
  ).json();
  const token = pub.publicToken as string;

  // A BARE external host — the genUI SPA is NOT loaded, so the bundle registers its
  // own elements cleanly. Data hydrates cross-origin (CORS on /api/public/*).
  await page.setContent(`<!doctype html><div id="host" style="height:800px"></div>`);
  await page.addScriptTag({ url: `${baseURL}/genui-page.js` }); // waits for load + execute
  await page.evaluate(
    ({ token, base }) => {
      const el = document.createElement("genui-page");
      el.setAttribute("token", token);
      el.setAttribute("base-url", base);
      document.getElementById("host")?.appendChild(el);
    },
    { token, base: baseURL ?? "" }
  );

  // The registered element renders the blueprint's widgets inline (not in an iframe).
  await expect(page.locator("genui-page")).toHaveCount(1);
  await expect(page.locator("widget-frame").first()).toBeVisible({ timeout: 30_000 });
});
