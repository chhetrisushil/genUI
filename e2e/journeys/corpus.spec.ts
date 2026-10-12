import { type Page, expect, test } from "@playwright/test";
import { waitForHydrated } from "../helpers";

// ── Journeys driven by the golden plan corpus ────────────────────────────────
// Every other journey renders the ONE canned offline dashboard, so the browser
// tier has only ever seen a single well-behaved plan. These drive real recorded
// plans through the same UI by asking for them by name (`corpus:<name>`), which
// the corpus provider resolves — see apps/server/app/llm/corpus.ts.
//
// The point is not more coverage of the renderer; it is coverage of the
// renderer against plan shapes a model actually produces and the canned one
// never exhibits: an upper-bound widget count, a static widget mixed in among
// data widgets, and geometry the composer had to repair.

async function generate(page: Page, prompt: string): Promise<void> {
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  const input = page.getByRole("textbox").first();
  await expect(input).toBeVisible();
  await input.fill(prompt);
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });
}

/** On-screen boxes for every widget, in CSS pixels. */
async function boxes(page: Page): Promise<{ x: number; y: number; w: number; h: number }[]> {
  const frames = page.locator("widget-frame");
  // Measured once: a frame's box is final only when its body has stopped swapping a skeleton for data.
  await waitForHydrated(page);
  const out: { x: number; y: number; w: number; h: number }[] = [];
  for (let i = 0; i < (await frames.count()); i += 1) {
    const b = await frames.nth(i).boundingBox();
    if (b !== null) out.push({ x: b.x, y: b.y, w: b.width, h: b.height });
  }
  return out;
}

test("renders a plan at the schema's upper bound", async ({ page }) => {
  await generate(page, "corpus:max-components");

  // Ten components: nine data widgets plus a static note, all of them framed.
  await expect(page.locator("widget-frame")).toHaveCount(10, { timeout: 30_000 });

  // Every built-in widget type appears, so this is the journey that would catch
  // a type that composes cleanly but has no element registered for it.
  for (const el of ["lu-timeseries", "lu-bar-chart", "lu-kpi", "lu-table", "lu-status-card"]) {
    await expect(page.locator(el).first()).toBeVisible({ timeout: 30_000 });
  }
});

test("keeps a static widget alongside hydrating ones", async ({ page }) => {
  await generate(page, "corpus:static-mixed");
  await expect(page.locator("widget-frame")).toHaveCount(3, { timeout: 30_000 });

  // The note carries its text inline and never hydrates. If handle numbering
  // ever skipped or double-counted it, one of the two data widgets would be
  // asking for a handle the manifest does not have and would render empty.
  await expect(page.getByText(/excludes refunds settled/)).toBeVisible();
  await expect(page.locator("lu-timeseries")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("lu-bar-chart")).toBeVisible({ timeout: 30_000 });
});

test("lays out a plan whose widgets all claimed the same cell", async ({ page }) => {
  await generate(page, "corpus:overlapping-positions");
  await expect(page.locator("widget-frame")).toHaveCount(4, { timeout: 30_000 });

  // normalizePositions repaired this server-side; this asserts the repair
  // survives all the way to the screen. Two widgets in one cell means one is
  // invisible, with nothing logged anywhere.
  const rendered = await boxes(page);
  expect(rendered.length).toBe(4);
  for (const [i, a] of rendered.entries()) {
    for (const b of rendered.slice(i + 1)) {
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      expect(overlap, `widget ${i} overlaps another on screen`).toBe(false);
    }
  }
});

test("renders right-to-left and over-long generated titles", async ({ page }) => {
  await generate(page, "corpus:rtl-and-long-titles");
  await expect(page.locator("widget-frame")).toHaveCount(3, { timeout: 30_000 });

  // Titles are model prose, so they are the string most likely to overflow its
  // frame. Asserting containment catches the truncation regression that a
  // count-only check cannot see.
  const frames = page.locator("widget-frame");
  for (let i = 0; i < (await frames.count()); i += 1) {
    const overflow = await frames.nth(i).evaluate((el) => {
      const h = el.shadowRoot?.querySelector("header") ?? el.querySelector("header");
      return h === null || h === undefined ? 0 : h.scrollWidth - h.clientWidth;
    });
    expect(overflow, `widget ${i} title overflows its header`).toBeLessThanOrEqual(1);
  }
});

test('pages a wizard view one step at a time (Layout role "wizard", loom-ui\'s container seam)', async ({
  page,
}) => {
  await generate(page, "corpus:wizard-view");
  const wizard = page.locator('[data-container-role="wizard"]');
  await expect(wizard.locator("[data-widget-id]")).toHaveCount(3, { timeout: 30_000 });
  await expect(wizard.getByText("Step 1 of 3")).toBeVisible();
  await expect(wizard.locator('[data-widget-id="headline"]')).toBeVisible();
  await expect(wizard.locator('[data-widget-id="by_region"]')).toBeHidden();
  await wizard.getByRole("button", { name: "Next" }).click();
  await expect(wizard.getByText("Step 2 of 3")).toBeVisible();
  await expect(wizard.locator('[data-widget-id="headline"]')).toBeHidden();
  // A hidden step hydrates the first time it is shown.
  await expect(wizard.locator('[data-widget-id="by_region"] lu-bar-chart')).toBeVisible({
    timeout: 30_000,
  });
  await wizard.getByRole("button", { name: "Back" }).click();
  await expect(wizard.getByText("Step 1 of 3")).toBeVisible();
});
