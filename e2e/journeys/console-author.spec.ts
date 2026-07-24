import { expect, test } from "@playwright/test";

// Authoring a page FROM the console, on-brand: create an application, hit "Author a
// new page…", and the home composer opens in that application's context (a banner
// confirms it). Generating there attaches the new page to the application — proven
// via the app's pages API. Selector-only (role/text).

test("author a new page from the console, attached to the application", async ({
  page,
  request,
  baseURL,
}) => {
  const bearer = (
    await (await request.post(`${baseURL}/api/auth/login`, { data: { userId: "alice" } })).json()
  ).token as string;

  // Log in and open the console.
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByText("Console", { exact: true }).click();
  await expect(page.getByRole("heading", { name: "Applications" })).toBeVisible();

  // Create an application → lands on its page.
  const slug = `author-${Date.now()}`;
  await page.getByPlaceholder(/Name/).fill("Brand Co");
  await page.getByPlaceholder(/slug/).fill(slug);
  await page.getByRole("button", { name: "Create application" }).click();
  await expect(page).toHaveURL(/#\/console\/a\//); // creating navigates to the app page
  await expect(page.getByText(`/${slug}`, { exact: true })).toBeVisible();
  const appId = /\/console\/a\/([^/?]+)/.exec(page.url())?.[1];
  expect(appId).toBeTruthy();

  // Author a new page → the composer opens in this application's context.
  await page.getByRole("button", { name: /Author a new page/ }).click();
  await expect(page.getByText(/Authoring a page for/)).toBeVisible();
  await expect(page.getByText("Brand Co")).toBeVisible();

  // Generate → lands in the studio for the freshly-created page.
  await page.getByPlaceholder(/Show me sales trends/).fill("sales overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });

  // The new page is attached to the application (a page of it).
  const { pages } = await (
    await request.get(`${baseURL}/api/applications/${appId}/pages`, {
      headers: { authorization: `Bearer ${bearer}` },
    })
  ).json();
  expect(pages.length).toBeGreaterThan(0);
});
