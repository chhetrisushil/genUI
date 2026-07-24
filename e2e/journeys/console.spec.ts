import { expect, test } from "@playwright/test";

// The console journey: a developer creates an application, attaches an authored
// page, and publishes it — surfacing the public /p/:token URL to link into an
// external app's navigation. Selector-only (role/text).

test("create an application, attach a page, and publish it", async ({ page, request, baseURL }) => {
  // Prereq: an authored dashboard for alice (generate is covered elsewhere).
  const bearer = (
    await (await request.post(`${baseURL}/api/auth/login`, { data: { userId: "alice" } })).json()
  ).token as string;
  await request.post(`${baseURL}/api/generate`, {
    headers: { authorization: `Bearer ${bearer}` },
    data: { prompt: "console page", requestId: `console-gen-${Date.now()}` },
  });

  // Log in and open the console.
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByText("Console", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Applications" })).toBeVisible();

  // Create an application → lands on its page.
  const slug = `c2e-${Date.now()}`;
  await page.getByPlaceholder(/Name/).fill("E2E Console");
  await page.getByPlaceholder(/slug/).fill(slug);
  await page.getByRole("button", { name: "Create application" }).click();
  await expect(page).toHaveURL(/#\/console\/a\//); // creating navigates to the app page
  await expect(page.getByText(`/${slug}`, { exact: true })).toBeVisible();

  // Attach the most-recent dashboard (index 1 — index 0 is the placeholder option).
  // Scope to the console's own select (the header has an RBAC user-switcher too).
  await page.locator("console-app-page select").selectOption({ index: 1 });
  await page.getByRole("button", { name: "Add", exact: true }).click();

  // Publish it → the public /p/:token URL is surfaced.
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByText("Public URL:")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("link", { name: /\/p\// })).toBeVisible();
});

test("creating an application slugifies a human-typed name/slug (no false 'required' error)", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByText("Console", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Applications" })).toBeVisible();

  // A name with spaces + caps and a slug field left blank — previously this tripped
  // the "a url-safe slug is required" error even though both looked filled in.
  const stamp = Date.now();
  await page.getByPlaceholder(/Name/).fill(`Sales Console ${stamp}`);
  // The live preview shows the normalized URL slug derived from the name.
  await expect(page.locator(".preview code")).toContainText(`/sales-console-${stamp}`);
  await page.getByRole("button", { name: "Create application" }).click();

  // It creates (no false "required" error) and lands on the app page, whose header
  // shows the slugified URL.
  await expect(page).toHaveURL(/#\/console\/a\//);
  await expect(page.locator("console-app-page")).toContainText(`/sales-console-${stamp}`);
});
