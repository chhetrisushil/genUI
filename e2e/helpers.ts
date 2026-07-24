import { type Page, expect } from "@playwright/test";

// Shared journey steps. Selector-only (role/text/css pierce open shadow DOM).

/** Log in via the demo picker and generate a dashboard, waiting for its six
 * offline widgets to hydrate. */
export async function loginAndGenerate(
  page: Page,
  userName: RegExp,
  prompt = "sales and inventory overview"
): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: userName }).click();

  const input = page.getByRole("textbox").first();
  await expect(input).toBeVisible();
  await input.fill(prompt);
  await page.getByRole("button", { name: "Generate", exact: true }).click();

  await expect(page.locator("widget-frame")).toHaveCount(6, { timeout: 30_000 });
}
