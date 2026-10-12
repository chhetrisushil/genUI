import * as fs from "node:fs";
import * as path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";
import { waitForHydrated } from "../helpers";

// ── Accessibility over every recorded plan ───────────────────────────────────
//
// i18n-a11y.spec.ts hand-checks specific ARIA on the ONE canned dashboard. That
// catches a regression in a widget's markup; it cannot catch a regression that
// arrives with a plan shape the canned dashboard does not have — a ten-widget
// grid, a static note among charts, a right-to-left title.
//
// For generated UI that is the common case: the markup did not change, the plan
// did. So this runs axe over every VALID corpus plan, and adds the checks axe
// cannot make because they are about generated CONTENT rather than about
// structure — a chart whose accessible name is its component id is perfectly
// valid HTML and useless to a screen reader.
//
// Scoped to the dashboard region. A whole-page scan would fold the app chrome's
// own issues into every one of these tests and fail them all for one unrelated
// button; the chrome is covered once, separately, at the bottom of this file.

const CORPUS_DIR = path.resolve(__dirname, "../../apps/server/test/corpus/plans");

interface Entry {
  name: string;
  label: string;
  plan: { components: { id: string; type: string; title: string }[] };
}

const VALID: Entry[] = fs
  .readdirSync(CORPUS_DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, f), "utf8")) as Entry)
  .filter((e) => e.label === "valid")
  .sort((a, b) => a.name.localeCompare(b.name));

/**
 * `generateLabel` exists because the button is CHROME and chrome is translated:
 * under `ar` it reads إنشاء, so an English-only selector silently never clicks
 * and the test dies at the next wait rather than at the cause. "Alice" is data
 * and stays verbatim in every language, which is what makes it a usable handle.
 */
async function generate(
  page: Page,
  name: string,
  locale = "",
  generateLabel = "Generate"
): Promise<void> {
  await page.goto(locale === "" ? "/" : `/?locale=${locale}`);
  await page.getByRole("button", { name: /Alice/ }).click();
  const input = page.getByRole("textbox").first();
  await expect(input).toBeVisible();
  await input.fill(`corpus:${name}`);
  await page.getByRole("button", { name: generateLabel, exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });
  // Scan the dashboard the reader gets, not a half-hydrated one: axe over a page that is still
  // swapping skeletons for charts checks whichever DOM it happened to catch.
  await waitForHydrated(page);
}

/**
 * The generated grid, addressed through the shadow roots it lives in.
 *
 * Every genUI component uses an open shadow root, and a plain `include`
 * selector does not cross one — axe takes an ARRAY of selectors as a path
 * instead. Written out rather than guessed: `dashboard-canvas` sits two roots deep.
 */
const DASHBOARD = ["genui-app", "studio-page", "dashboard-canvas"];

/** Serious + critical findings inside the generated dashboard. */
async function scanDashboard(page: Page) {
  const results = await new AxeBuilder({ page })
    .include(DASHBOARD)
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  // Minor and moderate findings are reported by axe but not gated: they are
  // real, and they are also where axe's false-positive rate lives. A suite that
  // fails on them gets muted, and then the serious ones go unread too.
  return results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
}

const describeViolations = (vs: Awaited<ReturnType<typeof scanDashboard>>) =>
  vs.map((v) => `${v.id} (${v.impact}) on ${v.nodes.length} node(s): ${v.help}`).join("\n") ||
  "none";

test.describe("axe over the golden corpus", () => {
  test("the corpus actually contains plans to check", () => {
    expect(VALID.length).toBeGreaterThan(3);
  });

  for (const entry of VALID) {
    test(`${entry.name} has no serious accessibility violations`, async ({ page }) => {
      await generate(page, entry.name);
      const violations = await scanDashboard(page);
      expect(describeViolations(violations)).toBe("none");
    });
  }
});

test.describe("what axe cannot check: the generated content itself", () => {
  // A widget whose accessible name is "revenue_trend" is valid HTML and useless
  // aloud. The name has to come from the model's TITLE, and the failure mode is
  // silent — the markup is correct either way.
  test("no widget is announced by its component id", async ({ page }) => {
    await generate(page, "max-components");
    const ids = new Set(
      (VALID.find((e) => e.name === "max-components")?.plan.components ?? []).map((c) => c.id)
    );
    const names = await accessibleNames(page);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(name.trim(), "a widget with no accessible name").not.toBe("");
      expect(ids.has(name.trim()), `"${name}" is a component id, not a title`).toBe(false);
    }
  });

  // A screen-reader rotor lists widgets by name. Ten widgets all called
  // "Revenue" is a dashboard nobody can navigate — and it is a plausible thing
  // for a model to produce, since nothing in the schema forbids it.
  test("every widget is distinguishable by name alone", async ({ page }) => {
    await generate(page, "max-components");
    const names = (await accessibleNames(page)).map((n) => n.trim().toLowerCase());
    expect(new Set(names).size, `duplicate widget names: ${names.join(" | ")}`).toBe(names.length);
  });

  // A note carries the model's own prose and never hydrates. If it reaches the
  // page as an unlabelled box, the explanation of the dashboard is invisible to
  // a screen reader while being perfectly visible on screen.
  test("a static note's prose is reachable, not just painted", async ({ page }) => {
    await generate(page, "static-mixed");
    const note = page.locator("widget-frame", { hasText: /excludes refunds settled/ });
    await expect(note).toHaveCount(1);
    const violations = await scanDashboard(page);
    expect(describeViolations(violations)).toBe("none");
  });

  test("a right-to-left dashboard is laid out right-to-left and stays clean", async ({ page }) => {
    await generate(page, "rtl-and-long-titles", "ar", "إنشاء");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl", { timeout: 15_000 });
    const violations = await scanDashboard(page);
    expect(describeViolations(violations)).toBe("none");
  });
});

/**
 * The accessible name of every widget, read from the HOST element.
 *
 * The host is where it has to be: `aria-labelledby` cannot cross a shadow
 * boundary, so a title rendered inside the shadow root is unreachable as a
 * label. Reading the host is therefore also the check — an empty result means
 * the widget genuinely has no name, not that this helper looked in the wrong
 * place.
 */
async function accessibleNames(page: Page): Promise<string[]> {
  return page
    .locator("widget-frame")
    .evaluateAll((frames) => frames.map((el) => (el.getAttribute("aria-label") ?? "").trim()));
}

// ── The chrome around the dashboard ──────────────────────────────────────────
// Checked ONCE, not per corpus plan: it is the same chrome every time, and
// folding it into the tests above would fail all six of them for one button.

test.describe("the app chrome", () => {
  test("has no critical accessibility violations", async ({ page }) => {
    await generate(page, "single-metric");
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    const critical = results.violations.filter((v) => v.impact === "critical");
    expect(describeViolations(critical)).toBe("none");
  });

  /**
   * Colour contrast is PINNED, not excluded.
   *
   * Five elements sit below the WCAG AA ratio today:
   *
   *   studio-page .active                  the active segmented button
   *   lu-time-range-picker .active         the active range button
   *   studio-page .primary                 the Share button
   *   chat-panel .user                     the reader's own chat bubble
   *   widget-frame .tag                    the PRIMARY badge on a "what" widget
   *
   * The last is inside GENERATED UI — it appears on every widget the model marks
   * as primary — so it is the one worth fixing first. All five need a brand
   * colour changed, which is a design decision and not one a test suite should
   * make on its own.
   *
   * Capped rather than waved through: these five keep failing quietly and a
   * SIXTH breaks the build. Excluding the rule outright would have meant never
   * hearing about the next one either. This number only ever goes down.
   */
  const KNOWN_CONTRAST_NODES = 5;

  test("has not grown any new contrast failures", async ({ page }) => {
    await generate(page, "single-metric");
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    const contrast = results.violations.filter((v) => v.id === "color-contrast");
    const nodes = contrast.flatMap((v) => v.nodes.map((n) => n.target.join(" ")));
    expect(nodes.length, `contrast failures now:\n${nodes.join("\n")}`).toBeLessThanOrEqual(
      KNOWN_CONTRAST_NODES
    );
  });
});
