import { type Locator, type Page, expect } from "@playwright/test";

// Shared journey steps. Selector-only (role/text/css pierce open shadow DOM).

/**
 * Every place a widget says it is still loading: the frame's skeleton (a bound widget with no
 * value yet) and a loom-ui body loading, or RE-loading over a value it already has ("pending" —
 * its svg is drawn, but its aria-label still reads "…: loading"), and the repair skeleton ("stale":
 * the binding is being re-derived, so a value read now would be the old one). A widget that stays
 * stale fails loudly after the timeout instead of passing on a skeleton. Playwright's css engine
 * pierces the open shadow roots in between.
 */
const STILL_LOADING =
  "widget-frame [data-state=loading], widget-frame [data-state=pending], widget-frame [data-state=stale]";

/**
 * Wait until the dashboard on the page has finished hydrating: at least one widget is framed and
 * none is loading or re-loading. A widget being VISIBLE says nothing about its data — a frame is
 * visible from the first paint, and a chart's svg is visible while a reload is in flight — so a
 * journey that reads a value, a label or geometry must wait on THIS, never on visibility.
 *
 * Only RENDERED widgets count: a wizard's other steps are not on the page (display:none) and do not
 * hydrate until the reader pages to them.
 *
 * A P2 widget is lazy BY DESIGN: it loads when it scrolls into the canvas's view (the canvas's
 * IntersectionObserver), so one below the fold is a skeleton until a reader scrolls to it. Right
 * after generation that never shows (the generation hop seeds every widget's data), but a reload or
 * a locale switch remounts the page without the seed. So this brings each still-loading widget into
 * view in turn — the way a reader would — and waits for it; a widget that does not settle even on
 * screen is genuinely stuck and fails here. The scroll positions are put back afterwards, so a
 * journey that measures geometry measures the page as it was.
 */
export async function waitForHydrated(page: Page | Locator, timeout = 30_000): Promise<void> {
  const owner = "page" in page ? page.page() : page;
  await expect(page.locator("widget-frame").first()).toBeVisible({ timeout });
  const scrolled = await saveScroll(owner);
  const loading = page.locator(STILL_LOADING).filter({ visible: true });
  try {
    await expect
      .poll(
        async () => {
          const n = await loading.count();
          // The first one still loading, brought on screen: a lazy widget starts loading, an eager
          // one in flight is unaffected. It may re-render or detach meanwhile; the next poll retries.
          if (n > 0)
            await loading
              .first()
              .scrollIntoViewIfNeeded({ timeout: 1_000 })
              .catch(() => {});
          return n;
        },
        { timeout, message: "a widget is still loading (even scrolled into view)" }
      )
      .toBe(0);
  } finally {
    await scrolled.restore();
  }
}

/** The window's and every dashboard canvas's scroll offsets, to put back after scrolling. */
async function saveScroll(page: Page): Promise<{ restore(): Promise<void> }> {
  const canvases = page.locator("dashboard-canvas");
  const win = await page.evaluate(() => [window.scrollX, window.scrollY] as const);
  const tops = await canvases.evaluateAll((els) => els.map((el) => el.scrollTop));
  return {
    async restore() {
      await canvases.evaluateAll((els, saved) => {
        els.forEach((el, i) => {
          if (saved[i] !== undefined) el.scrollTop = saved[i];
        });
      }, tops);
      await page.evaluate(([x, y]) => window.scrollTo(x, y), win);
    },
  };
}

/**
 * The signed-out picker OR the signed-in page, whichever this navigation lands on. The shell
 * renders NOTHING until its bootstrap (the user directory + the saved session) settles, so a
 * one-shot `isVisible()` right after `goto` reads "no picker" on a slow first paint and the
 * journey then waits for a textbox that only appears after signing in.
 */
export async function signInIfAsked(page: Page, userName: RegExp = /Alice/): Promise<void> {
  const picker = page.getByRole("button", { name: userName });
  const signedIn = page.getByRole("textbox").first();
  await expect(picker.or(signedIn).first()).toBeVisible({ timeout: 30_000 });
  if (await picker.isVisible()) await picker.click();
}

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
  await waitForHydrated(page);
}
