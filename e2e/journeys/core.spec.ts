import { expect, test } from "@playwright/test";

// Core happy-path journey against the real UI + server (offline, seeded). Selector-
// only: getByRole/getByText/css all pierce the open shadow DOM every genUI Lit
// component uses. Offline generation is deterministic (the fixed 6-widget plan).

test("login as Alice and generate a dashboard with six widgets", async ({ page }) => {
  await page.goto("/");

  // Demo login picker — pick Alice (all-regions).
  await page.getByRole("button", { name: /Alice/ }).click();

  // Home: describe a dashboard and generate it.
  const prompt = page.getByRole("textbox").first();
  await expect(prompt).toBeVisible();
  await prompt.fill("sales and inventory overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();

  // The studio opens and the offline plan's six widgets hydrate.
  await expect(page.locator("widget-frame")).toHaveCount(6, { timeout: 30_000 });

  // The conversation panel is present (agent summary lands there).
  await expect(page.locator("chat-panel")).toBeVisible();
});
