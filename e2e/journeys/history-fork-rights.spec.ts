import { expect, test } from "@playwright/test";
import { loginAndGenerate } from "../helpers";

// A fork copies a checkpoint's providers into a dashboard the forker owns — and so can open in
// the developer view — so it needs edit rights (user ruling; the server answers a viewer's fork
// with 403). The studio's history preview offers "Fork from here" to the owner and editors only.

test("the history preview offers fork to the owner, never to a review-share viewer", async ({
  page,
  browser,
  request,
}) => {
  await loginAndGenerate(page, /Alice/);
  // A refine makes a second checkpoint, so v0 is history (the head is never previewed).
  const refine = page.getByPlaceholder(/Refine this dashboard/);
  await refine.fill("focus on the EMEA region");
  await refine.press("Enter");
  await expect(page.getByText(/Offline fallback/i).first()).toBeVisible({ timeout: 30_000 });
  const dashboardId = (/\/d\/([^/?#]+)/.exec(page.url()) as RegExpExecArray)[1];

  // The owner previews v0 (once the history shows v1 as the head): fork is offered.
  await expect(page.locator("history-drawer .node")).toHaveCount(2, { timeout: 30_000 });
  await page.locator("history-drawer .node").first().click();
  await expect(page.getByRole("button", { name: "Back to latest" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Fork from here" })).toBeVisible();

  // A live REVIEW share, opened by Bob in the studio.
  const { token: alice } = (await (
    await request.post("/api/auth/login", { data: { userId: "alice" } })
  ).json()) as { token: string };
  const share = (await (
    await request.post(`/api/dashboards/${dashboardId}/share`, {
      headers: { authorization: `Bearer ${alice}` },
      data: { mode: "live", access: "review" },
    })
  ).json()) as { token: string };

  const bobContext = await browser.newContext();
  const bob = await bobContext.newPage();
  await bob.goto("/");
  await bob.getByRole("button", { name: /Bob/ }).click();
  await expect(bob.getByRole("textbox").first()).toBeVisible();
  await bob.goto(`/#/d/${dashboardId}?share=${share.token}`);
  await expect(bob.locator("history-drawer .node")).toHaveCount(2, { timeout: 30_000 });
  await bob.locator("history-drawer .node").first().click();
  await expect(bob.getByRole("button", { name: "Back to latest" })).toBeVisible();
  await expect(bob.getByRole("button", { name: "Fork from here" })).toHaveCount(0);
  await bobContext.close();
});
