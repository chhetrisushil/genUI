import { expect, test } from "@playwright/test";
import { loginAndGenerate } from "../helpers";

// Journeys beyond the core generate: an in-studio refine round-trip, and the RBAC
// lever (Bob generating his own region-scoped dashboard). Offline + seeded, so
// deterministic.

test("refine a generated dashboard in the studio", async ({ page }) => {
  await loginAndGenerate(page, /Alice/);

  const refine = page.getByPlaceholder(/Refine this dashboard/);
  await expect(refine).toBeVisible();
  await refine.fill("focus on the EMEA region");
  await refine.press("Enter");

  // The refine round-trips: the offline agent summary lands in the chat and the
  // dashboard still renders its widgets.
  await expect(page.getByText(/Offline fallback/i).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("widget-frame")).toHaveCount(6);
});

test("Bob signs in and generates his own (region-scoped) dashboard", async ({ page }) => {
  // Bob is EMEA-scoped; the offline plan is the same 6-widget layout, proving the
  // full sign-in → generate → hydrate path works for a non-admin, restricted user.
  await loginAndGenerate(page, /Bob/);
  await expect(page.locator("chat-panel")).toBeVisible();
});
