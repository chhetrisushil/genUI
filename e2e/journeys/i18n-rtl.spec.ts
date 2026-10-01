import { expect, test } from "@playwright/test";

// Right-to-left, end to end (localization PRD §25).
//
// One Blueprint serves both directions: the CSS is written with logical
// properties, so the browser mirrors the layout from `dir` alone and nothing in
// the stored artifact mentions a direction at all.
//
// The suite ships a small `ar` catalogue (see e2e/boot-server.ts), and it has to
// for these to mean anything. `<html dir>` follows the language the page is
// actually RENDERED in, not the one the reader asked for: with no Arabic
// catalogue the chrome would be English, and English text inside a mirrored
// layout reads worse than English laid out normally. Direction is something a
// locale earns by having words.

test("an RTL language flips the document, and an LTR one does not", async ({ page }) => {
  await page.goto("/?locale=ar");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

  await page.goto("/?locale=de");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
});

test("a language with no catalogue is NOT mirrored, because it renders English", async ({
  page,
}) => {
  // `he` is right-to-left but unshipped here. Mirroring the layout while every
  // word in it is English would be worse than not mirroring: direction follows
  // the text actually on screen.
  await page.goto("/?locale=he");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
});

test("a mirrored page lays its chrome out from the other edge", async ({ page }) => {
  await page.goto("/?locale=ar");
  // "Alice" is DATA and stays verbatim in every language, which is what makes it
  // a usable handle on a page whose chrome is not English.
  await page.getByRole("button", { name: /Alice/ }).click();
  await expect(page.getByText("مساحات العمل")).toBeVisible();

  const direction = await page.evaluate(() => getComputedStyle(document.body).direction);
  expect(direction).toBe("rtl");
});

test("charts keep their own orientation inside a mirrored page", async ({ page }) => {
  // Built in English, then switched — the path a reader actually takes, and it
  // exercises the live direction change rather than only the initial paint.
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByPlaceholder(/Show me sales trends/).fill("sales and inventory overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });

  const chart = page.locator("lu-timeseries").first();
  await expect(chart).toBeVisible({ timeout: 30_000 });
  await page.locator("genui-locale-picker select").selectOption("ar");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

  // PRD §25 behaviour "preserve". A time axis reads left-to-right in data
  // visualisation across languages; mirroring one would make a rising trend
  // descend, which is a false statement about the data rather than a
  // translation of it. The page around it is still rtl.
  await expect(chart).toHaveAttribute("dir", "ltr");
  expect(await page.evaluate(() => document.documentElement.dir)).toBe("rtl");
});

test("switching language switches direction without a reload", async ({ page }) => {
  await page.goto("/?locale=ar");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.getByRole("button", { name: /Alice/ }).click();

  const picker = page.locator("genui-locale-picker select");
  await expect(picker).toBeVisible();
  await picker.selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
});
