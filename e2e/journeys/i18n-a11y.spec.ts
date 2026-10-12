import { expect, test } from "@playwright/test";
import { waitForHydrated } from "../helpers";

// Accessible names for generated content (localization PRD §41).
//
// Before this, every data widget in genUI had exactly zero ARIA: a chart is an
// <svg> full of coordinates, so a dashboard was unreadable without sight however
// well its titles were translated. The description has to be BOTH localized (it
// is prose) and formatted for the reader (a description reading "1234567.89" is
// worse than the chart it describes), which is why it is built from `t()` with
// ICU parameters rather than assembled from fragments.

async function dashboard(page: import("@playwright/test").Page, locale = ""): Promise<void> {
  await page.goto(locale === "" ? "/" : `/?locale=${locale}`);
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByPlaceholder(/Show me sales trends/).fill("sales and inventory overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });
  // Every description below is read once, so the data has to be in: a chart is visible (its svg
  // drawn) while a reload is still in flight, and its label then reads "…: loading".
  await waitForHydrated(page);
}

test("a chart tells a screen reader what it is a chart of", async ({ page }) => {
  await dashboard(page);
  const chart = page.locator("lu-timeseries").first();
  await expect(chart).toBeVisible({ timeout: 30_000 });

  const label = await chart.evaluate(
    (el) => el.shadowRoot?.querySelector("svg")?.getAttribute("aria-label") ?? ""
  );
  // Names the widget and its series with their latest values; the kind is asserted below.
  expect(label).toMatch(/Revenue & Orders/);
  expect(label.length).toBeGreaterThan(20);

  const role = await chart.evaluate(
    (el) => el.shadowRoot?.querySelector("svg")?.getAttribute("role") ?? ""
  );
  expect(role).toBe("img");
});

test("a chart's description names the chart kind", async ({ page }) => {
  await dashboard(page);
  const chart = page.locator("lu-timeseries").first();
  await expect(chart).toBeVisible({ timeout: 30_000 });
  // A WAITING assertion, not a read: the description is final only once the series has loaded.
  await expect(chart.locator("svg").first()).toHaveAttribute("aria-label", /line chart/);
});

test("a table carries a caption naming its shape", async ({ page }) => {
  await dashboard(page);
  const table = page.locator("lu-table").first();
  await expect(table).toBeVisible({ timeout: 30_000 });

  const caption = await table.evaluate(
    (el) => el.shadowRoot?.querySelector("caption")?.textContent?.trim() ?? ""
  );
  expect(caption).toMatch(/table with \d+ rows?/);
  // Present to a screen reader, absent to the eye — the headings are already on
  // screen, so showing it twice would be noise.
  const visible = await table.evaluate(
    (el) => (el.shadowRoot?.querySelector("caption") as HTMLElement | null)?.offsetWidth ?? 0
  );
  expect(visible).toBeLessThanOrEqual(1);
});

test("the accessible description is localized, not just the visible text", async ({ page }) => {
  // The description is prose and goes through the catalogue like any other. `zz`
  // translates the dashboard's own words, so a translated title must appear
  // inside the ARIA description too — the two cannot drift.
  await dashboard(page, "zz");
  const chart = page.locator("lu-timeseries").first();
  await expect(chart).toBeVisible({ timeout: 30_000 });
  const label = await chart.evaluate(
    (el) => el.shadowRoot?.querySelector("svg")?.getAttribute("aria-label") ?? ""
  );
  expect(label).toMatch(/\[human]/);
});

test("numbers inside a description are formatted for the reader", async ({ page }) => {
  await dashboard(page, "de");
  const card = page.locator("lu-kpi").first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  const read = () =>
    card.evaluate(
      (el) => el.shadowRoot?.querySelector("[role=group]")?.getAttribute("aria-label") ?? ""
    );
  // The element is visible while still loading: wait for the value to arrive.
  await expect.poll(read, { timeout: 30_000 }).not.toMatch(/loading/);
  const label = await read();
  // German grouping, exactly as the visible value uses — a description saying
  // "1234567.89" would be worse than the widget it describes.
  expect(label).toMatch(/\d{1,3}(\.\d{3})+/);
  expect(label).not.toMatch(/\d{1,3}(,\d{3})+/);
});

test("a status card announces itself politely", async ({ page }) => {
  await dashboard(page);
  const card = page.locator("lu-status-card").first();
  if ((await card.count()) === 0) test.skip(true, "this dashboard has no status card");
  await expect(card).toBeVisible({ timeout: 30_000 });
  const live = await card.evaluate(
    (el) => el.shadowRoot?.querySelector("[role=status]")?.getAttribute("aria-live") ?? ""
  );
  // A status changing under someone reading is the one case worth interrupting
  // for — politely, not assertively.
  expect(live).toBe("polite");
});
