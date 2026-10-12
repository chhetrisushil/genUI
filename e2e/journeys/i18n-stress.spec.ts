import { expect, test } from "@playwright/test";
import { waitForHydrated } from "../helpers";
import { type StressFinding, stressProbe, summarize } from "../lib/stress";

// Locale stress testing (localization PRD §27).
//
// The presubmit gate checks the ARTIFACT, and says so: text overflow, RTL and
// accessibility are explicitly deferred here, because none of them is decidable
// from a blueprint. They need a real page, at a real width, in a real locale.
//
// Structural rather than linguistic. This cannot tell you a translation is
// wrong; it tells you the layout stopped working — which is what a longer
// language actually does, and what nobody notices while developing in English.
//
// The locales are chosen for what they EXERCISE rather than for coverage:
//
//   en      the control. A finding here is a pre-existing bug, not a
//           localization one, and separating those is the whole point.
//   en-XA   generated from the source catalogue and ~35% longer by
//           construction — roughly what German does to English. This is what
//           makes the suite useful before any real translation is paid for.
//   ar      right-to-left, mirroring the whole layout.
//   zz      a real (partial) catalogue, so translated and fallback strings sit
//           side by side — the mixed state a rollout actually ships in.

const LOCALES = ["en", "en-XA", "ar", "zz"] as const;

/** Widths where the layout is expected to hold. */
const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "laptop", width: 1024, height: 768 },
] as const;

async function probe(page: import("@playwright/test").Page): Promise<StressFinding[]> {
  // The probe is serialized into the page, so it must not close over anything.
  return page.evaluate(stressProbe);
}

async function home(page: import("@playwright/test").Page, locale: string): Promise<void> {
  await page.goto(`/?locale=${locale}`);
  await page.getByRole("button", { name: /Alice/ }).click();
  // A stable anchor in every locale: the demo identity is DATA and never
  // translated, so it does not need a per-locale selector.
  await expect(page.locator("genui-locale-picker")).toBeVisible();
}

for (const locale of LOCALES) {
  for (const viewport of VIEWPORTS) {
    test(`the console holds together in ${locale} at ${viewport.name}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await home(page, locale);
      const findings = await probe(page);
      expect(findings, `\n  ${summarize(findings)}\n`).toEqual([]);
    });
  }
}

test("a generated dashboard holds together in a longer language", async ({ page }) => {
  // The case the pseudo-locale exists for: a dashboard laid out around English
  // titles, rendered with every string a third longer.
  //
  // Built in English and then switched, rather than driven through a
  // pseudo-localized UI. Selectors that depend on accented pseudo-text are
  // brittle for no benefit — the layout under test is the same either way, and
  // switching also exercises the re-render.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByPlaceholder(/Show me sales trends/).fill("sales and inventory overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });
  await expect(page.locator("lu-kpi").first()).toBeVisible({ timeout: 30_000 });
  await page.locator("genui-locale-picker select").selectOption("en-XA");
  // A language switch REMOUNTS the page, which refetches the dashboard: probe the re-hydrated
  // page, not the moment between (a probe of a blank page finds nothing and passes).
  await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
  await waitForHydrated(page);

  const findings = await probe(page);
  expect(findings, `\n  ${summarize(findings)}\n`).toEqual([]);
});

test("a generated dashboard holds together mirrored", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  await page.getByPlaceholder(/Show me sales trends/).fill("sales and inventory overview");
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  await expect(page).toHaveURL(/#\/d\//, { timeout: 30_000 });
  await expect(page.locator("lu-kpi").first()).toBeVisible({ timeout: 30_000 });

  await page.locator("genui-locale-picker select").selectOption("ar");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await waitForHydrated(page);

  const findings = await probe(page);
  expect(findings, `\n  ${summarize(findings)}\n`).toEqual([]);
});

test("the probe can actually fail", async ({ page }) => {
  // A guard that cannot fire reads as coverage. This forces each condition and
  // checks the probe notices — otherwise a green stress suite proves nothing
  // about the page and everything about the probe having been switched off.
  await home(page, "en");
  const findings = await page.evaluate((probeSource) => {
    const el = document.createElement("div");
    el.style.cssText = "width:20px;overflow:hidden;white-space:nowrap;position:fixed;top:0";
    el.textContent = "a string far too long for the box it has been given";
    document.body.appendChild(el);
    const button = document.createElement("button");
    button.style.cssText = "position:fixed;top:0";
    document.body.appendChild(button); // no text, no aria-label
    // ...and the one deliberate clip it must NOT report: screen-reader-only text.
    const srOnly = document.createElement("span");
    srOnly.style.cssText =
      "position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
    srOnly.textContent = "sr-only text far longer than its one-pixel box";
    document.body.appendChild(srOnly);
    // eslint-disable-next-line no-new-func
    const run = new Function(`return (${probeSource})()`) as () => unknown[];
    const out = run();
    el.remove();
    button.remove();
    srOnly.remove();
    return out;
  }, stressProbe.toString());

  const kinds = (findings as StressFinding[]).map((f) => f.kind);
  expect(kinds).toContain("text-clipped");
  expect(kinds).toContain("missing-accessible-name");
  expect(
    (findings as StressFinding[]).filter((f) => f.where.includes("sr-only text")),
    "visually-hidden text is not clipped text"
  ).toEqual([]);
});
