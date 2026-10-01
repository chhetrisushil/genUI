import { expect, test } from "@playwright/test";

// The external-navigation payoff: a published page renders chrome-less at /p/:token
// (no login, no app shell) and is embeddable in an iframe from another host.

test("a published page renders chrome-less at /p/:token and is iframe-embeddable", async ({
  page,
  request,
  baseURL,
}) => {
  // Publish a page via the API (login → app → generate → attach → publish).
  const bearer = (
    await (await request.post(`${baseURL}/api/auth/login`, { data: { userId: "alice" } })).json()
  ).token as string;
  const auth = { authorization: `Bearer ${bearer}` };
  const app = await (
    await request.post(`${baseURL}/api/applications`, {
      headers: auth,
      data: { name: "Embed App", slug: `embed-${Date.now()}` },
    })
  ).json();
  const gen = await (
    await request.post(`${baseURL}/api/generate`, {
      headers: auth,
      data: { prompt: "sales overview", requestId: "embed-gen" },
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
  expect(token).toBeTruthy();

  // 1. Direct: /p/:token renders the six widgets with NO app shell / login.
  await page.goto(`/p/${token}`);
  await expect(page.locator("widget-frame")).toHaveCount(6, { timeout: 30_000 });
  await expect(page.locator("genui-app")).toHaveCount(0); // chrome-less: no app shell
  await expect(page.locator("genui-embed-page")).toHaveCount(1);
  // The public page gets each widget's OWN filters without any wiring: the canvas derives them
  // from the served wire (a regression here left the embed with the page bar only).
  await expect(
    page.locator("widget-frame").locator('button[title="Filter this widget"]').first()
  ).toBeVisible();

  // 2. Iframe: framing is permitted (CSP frame-ancestors *) and a widget renders inside.
  await page.setContent(
    `<iframe src="${baseURL}/p/${token}" style="width:1000px;height:800px;border:0"></iframe>`
  );
  await expect(page.frameLocator("iframe").locator("widget-frame").first()).toBeVisible({
    timeout: 30_000,
  });
});
