import { expect, test } from "@playwright/test";
import { waitForHydrated } from "../helpers";

// Locale-aware presentation of SEMANTIC values (localization PRD §21–22, §42–44).
//
// Distinct from the other two i18n journeys, which are about WORDS. This one is
// about numbers and dates, and it has a property the word half does not: it needs
// no catalogue at all. `de` has no locale file here, so every label on screen is
// still English — and the numbers are still German, because grouping and decimal
// separators come from Intl rather than from a translation.
//
// Before this existed the widgets hardcoded en-US: "1,234.50" for every reader,
// "1.2M" where German writes "1,2 Mio.", and month names out of a literal table.

/** Generate the deterministic offline dashboard, in the given locale. */
async function generated(page: import("@playwright/test").Page, locale: string): Promise<void> {
  await page.goto(`/?locale=${locale}`);
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByPlaceholder(/Show me sales trends/).fill("sales and inventory overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });
  // The values are read once: every card must hold its value (a loading card has no `.value`).
  await waitForHydrated(page);
}

/** The rendered text of every metric card on the page. */
async function metricValues(page: import("@playwright/test").Page): Promise<string[]> {
  const cards = page.locator("lu-kpi");
  await expect(cards.first()).toBeVisible({ timeout: 30_000 });
  return cards.evaluateAll((els) =>
    els.map((el) => el.shadowRoot?.querySelector(".value")?.textContent?.trim() ?? "")
  );
}

test("numbers are grouped the way the reader writes them", async ({ page }) => {
  await generated(page, "de");
  const de = await metricValues(page);
  expect(de.length).toBeGreaterThan(0);

  // German groups with "." and decimalizes with "," — the exact inverse of en-US.
  // At least one KPI is large enough to carry a grouping separator.
  const grouped = de.filter((v) => /\d{1,3}(\.\d{3})+/.test(v));
  expect(grouped.length).toBeGreaterThan(0);

  // And none of them is still in US form.
  expect(de.filter((v) => /\d{1,3}(,\d{3})+/.test(v))).toHaveLength(0);
});

test("the same dashboard in en-US uses US separators", async ({ page }) => {
  await generated(page, "en-US");
  const en = await metricValues(page);
  expect(en.filter((v) => /\d{1,3}(,\d{3})+/.test(v)).length).toBeGreaterThan(0);
});

test("presentation localizes without a locale file, because it is not translation", async ({
  page,
}) => {
  // `de` has no catalogue in this suite, so the chrome is English...
  await generated(page, "de");
  await expect(page.getByRole("button", { name: "Publish" })).toBeVisible();

  // ...and the numbers are German anyway. This is the property that makes
  // semantic values worth storing: it needs no translation team.
  const values = await metricValues(page);
  expect(values.some((v) => /\d{1,3}(\.\d{3})+/.test(v))).toBe(true);
});

test("a currency keeps its own currency and only changes shape", async ({ page }) => {
  // The seeded revenue KPI is USD. A German reader is owed German digit grouping,
  // NOT euros — converting would be data localization, which is a tool's job and
  // not a renderer's (PRD §24).
  await generated(page, "de");
  const values = await metricValues(page);
  const money = values.filter((v) => v.includes("$"));
  expect(money.length).toBeGreaterThan(0);
  expect(values.some((v) => v.includes("€"))).toBe(false);
});
