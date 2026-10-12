import { expect, test } from "@playwright/test";

// Per-app style guide: an application's brand tokens are applied to its published
// pages. Set an accent via the API, publish a page in the app, and assert the
// public /p/:token page renders with that accent as the --gx-accent custom property.

test("an application's brand accent themes its published page", async ({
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
      data: { name: "Brand App", slug: `brand-${Date.now()}` },
    })
  ).json();
  await request.post(`${baseURL}/api/applications/${app.id}/style`, {
    headers: auth,
    data: { tokens: { accent: "rgb(225, 29, 72)" } },
  });
  const gen = await (
    await request.post(`${baseURL}/api/generate`, {
      headers: auth,
      data: { prompt: "sales overview", requestId: `style-gen-${Date.now()}` },
    })
  ).json();
  await request.patch(`${baseURL}/api/dashboards/${gen.dashboardId}/application`, {
    headers: auth,
    data: { applicationId: app.id },
  });
  const pub = await (
    await request.post(`${baseURL}/api/dashboards/${gen.dashboardId}/publish`, { headers: auth })
  ).json();

  await page.goto(`/p/${pub.publicToken}`);
  await expect(page.locator("widget-frame").first()).toBeVisible({ timeout: 30_000 });

  // The application's accent is applied as the --gx-accent custom property.
  await expect
    .poll(() =>
      page
        .locator("genui-page")
        .evaluate((el) => getComputedStyle(el).getPropertyValue("--gx-accent").trim())
    )
    .toBe("rgb(225, 29, 72)");
});
