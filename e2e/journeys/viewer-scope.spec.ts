import { expect, test } from "@playwright/test";
import { mintViewerToken } from "../../apps/server/app/http/viewerToken";

// Per-viewer scoping (NFR3) through the <genui-page> embed. An application that
// requires a viewer token publishes a page; the embed renders it only when given a
// valid viewer token (which the embedding app mints with the shared secret), and
// fails clearly without one — proving the token flows through the embed transport.

const SECRET = "e2e-viewer-secret-abcdefghijkl";

test("<genui-page> renders a per-viewer-scoped page with a viewer token, refuses without", async ({
  page,
  request,
  baseURL,
}) => {
  const bearer = (
    await (await request.post(`${baseURL}/api/auth/login`, { data: { userId: "alice" } })).json()
  ).token as string;
  const auth = { authorization: `Bearer ${bearer}` };

  const app = await (
    await request.post(`${baseURL}/api/applications`, {
      headers: auth,
      data: { name: "Scoped App", slug: `scoped-${Date.now()}` },
    })
  ).json();
  await request.post(`${baseURL}/api/applications/${app.id}/viewer-auth`, {
    headers: auth,
    data: { secret: SECRET, required: true },
  });
  const gen = await (
    await request.post(`${baseURL}/api/generate`, {
      headers: auth,
      data: { prompt: "sales overview", requestId: `vs-gen-${Date.now()}` },
    })
  ).json();
  await request.patch(`${baseURL}/api/dashboards/${gen.dashboardId}/application`, {
    headers: auth,
    data: { applicationId: app.id },
  });
  const pub = await (
    await request.post(`${baseURL}/api/dashboards/${gen.dashboardId}/publish`, { headers: auth })
  ).json();
  const token = pub.publicToken as string;

  const viewerToken = mintViewerToken(SECRET, {
    sub: "external-user",
    regions: ["EMEA"],
    aud: app.id,
  });

  await page.setContent(`<!doctype html><div id="host" style="height:800px"></div>`);
  await page.addScriptTag({ url: `${baseURL}/genui-page.js` });

  // WITHOUT a viewer token → the embed refuses (data would otherwise all 401).
  await page.evaluate(
    ({ token, base }) => {
      const el = document.createElement("genui-page");
      el.setAttribute("token", token);
      el.setAttribute("base-url", base);
      el.id = "no-token";
      document.getElementById("host")?.appendChild(el);
    },
    { token, base: baseURL ?? "" }
  );
  await expect(page.locator("#no-token")).toContainText(/viewer token/i, { timeout: 30_000 });

  // WITH a valid viewer token → the page hydrates and renders its widgets.
  await page.evaluate(
    ({ token, base, viewerToken }) => {
      const el = document.createElement("genui-page");
      el.setAttribute("token", token);
      el.setAttribute("base-url", base);
      el.setAttribute("viewer-token", viewerToken);
      el.id = "with-token";
      document.getElementById("host")?.appendChild(el);
    },
    { token, base: baseURL ?? "", viewerToken }
  );
  await expect(page.locator("#with-token widget-frame").first()).toBeVisible({ timeout: 30_000 });
});
