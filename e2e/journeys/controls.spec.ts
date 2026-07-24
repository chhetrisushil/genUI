import { expect, test } from "@playwright/test";

// Interactive control panel: a "controls" widget on a live dashboard whose fields
// bind to tool parameters. Changing the granularity filter and hitting Apply
// re-hydrates the dashboard IN PLACE — the client sends the chosen params on the
// very next /api/hydrate batch (no generation, no navigation). Selector-only.

test("a control panel re-scopes the live dashboard via hydrate params", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();

  // Generate a dashboard fronted by a filter panel (offline stand-in).
  await page.getByPlaceholder(/Show me sales trends/).fill("sales overview with a filter panel");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });

  // The control panel renders (static — no hydration needed).
  const apply = page.getByRole("button", { name: "Apply", exact: true });
  await expect(apply).toBeVisible({ timeout: 30_000 });

  // Choose a coarser granularity, then Apply → the next hydrate batch carries it.
  await page.locator(".controls-widget select").selectOption("week");
  const filtered = page.waitForRequest(
    (r) =>
      r.url().includes("/api/hydrate") &&
      (r.postData() ?? "").includes('"params"') &&
      (r.postData() ?? "").includes('"granularity":"week"')
  );
  await apply.click();
  await filtered; // the filter reached the server — re-hydration in place
});
