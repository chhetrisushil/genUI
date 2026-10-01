import { expect, test } from "@playwright/test";

// The DERIVED filter bar: a generated dashboard renders controls for the filter
// catalogue captured from its tools' input schemas — no `controls` widget, no
// model involvement. Picking a value re-hydrates the page in place; a widget's
// own dimension re-hydrates that widget alone. Selector-only.

test("a generated dashboard renders its captured filters and applies them", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();

  // A plain dashboard — no filter-panel widget in the prompt, so anything on
  // screen was derived from the tool schemas.
  await page.getByPlaceholder(/Show me sales trends/).fill("sales overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });

  const bar = page.locator("filter-bar");
  await expect(bar).toBeVisible({ timeout: 30_000 });

  // Region is a page-level enum: two or more widgets' tools accept it, and its
  // domain came from the schema — including the blank "clear" choice.
  const region = bar.locator('select[name="region"]');
  await expect(region).toBeVisible();
  await expect(region.locator("option")).toHaveText(["—", "APAC", "EMEA", "LATAM", "NA"]);

  // The studio's own top-bar picker stays the single window control.
  await expect(bar.locator("lu-time-range-picker")).toHaveCount(0);

  // Choosing a region re-hydrates every widget that accepts it, in place.
  const filtered = page.waitForRequest(
    (r) =>
      r.url().includes("/api/hydrate") &&
      (r.postData() ?? "").includes('"params"') &&
      (r.postData() ?? "").includes('"region":"EMEA"')
  );
  await region.selectOption("EMEA");
  await filtered;
  await expect(page).toHaveURL(/#\/d\//); // data-only: no navigation, no new version

  // The bar reports what is applied, and clearing takes it back off the wire.
  const clear = bar.getByRole("button", { name: "Clear" });
  await expect(clear).toBeVisible();
  const cleared = page.waitForRequest(
    (r) => r.url().includes("/api/hydrate") && !(r.postData() ?? "").includes('"region"')
  );
  await clear.click();
  await cleared;
});

test("a widget-scoped filter re-hydrates that widget alone", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByPlaceholder(/Show me sales trends/).fill("sales overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });
  await expect(page.locator("filter-bar")).toBeVisible({ timeout: 30_000 });

  // A widget whose tool accepts a dimension no sibling does gets its own control.
  const frame = page
    .locator("widget-frame", { has: page.locator('button[title="Filter this widget"]') })
    .first();
  await expect(frame).toBeVisible();
  await frame.locator('button[title="Filter this widget"]').click();

  const popover = frame.locator(".popover.filters");
  await expect(popover).toBeVisible();
  const control = popover.locator("select, input").first();
  await expect(control).toBeVisible();

  // Applying sends the override on THAT component's request entry — not as a
  // dashboard-level param, and not on any sibling's entry.
  const scoped = page.waitForRequest((r) => {
    if (!r.url().includes("/api/hydrate")) return false;
    const body = JSON.parse(r.postData() ?? "{}") as {
      params?: unknown;
      requests?: { params?: unknown }[];
    };
    const withParams = (body.requests ?? []).filter((x) => x.params !== undefined);
    return body.params === undefined && withParams.length === 1;
  });
  await popover.getByRole("button", { name: "Apply" }).click();
  await scoped;
});
