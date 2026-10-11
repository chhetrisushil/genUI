import { type Page, expect, test } from "@playwright/test";

// ── The authoring app, end to end (slice 6.2 / A5) ───────────────────────────
// apps/authoring against the REAL server and database, in a real browser, served by the real server under /authoring/
// (the production static path, same origin as /api).
//
// create (ingest a prompt) -> insert a widget -> rename it -> bind it to a live tool -> preview ->
// presubmit -> submit for approval naming a SECOND user -> that user approves -> promote -> publish
// -> the login-free public page, in two languages.
//
// The two-person rule is the server default here (no GENUI_ALLOW_SELF_APPROVAL), so the journey
// also pins what the UI must not offer: the asker is not a choosable approver, and the asker is
// never shown a vote button.
//
// Selector-only (role / text / css). Playwright's engines pierce the open shadow roots every
// authoring component uses.

// The server sends a strict CSP on the authoring HTML (script-src 'self', frame-ancestors 'none'…).
// A violation does not fail a page by itself - the browser just logs it - so watch for it.
const cspViolations = (page: Page, sink: string[]): void => {
  page.on("console", (m) => {
    if (/Content[ -]Security[ -]Policy|violates the following/i.test(m.text())) sink.push(m.text());
  });
  page.on("pageerror", (e) => {
    if (/Content[ -]Security[ -]Policy/i.test(e.message)) sink.push(e.message);
  });
};

const login = async (page: Page, who: RegExp): Promise<void> => {
  await page.goto("./");
  await page.getByRole("button", { name: who }).click();
  await expect(page.getByRole("heading", { name: "Blueprints" })).toBeVisible();
};

const token = async (
  request: import("@playwright/test").APIRequestContext,
  userId: string
): Promise<string> =>
  (
    (await (await request.post("/api/auth/login", { data: { userId } })).json()) as {
      token: string;
    }
  ).token;

test("author a blueprint, get a second person's approval, promote, publish, and read the public page", async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const violations: string[] = [];
  const title = `Journey board ${Date.now().toString(36)}`;

  cspViolations(page, violations);

  // ── Alice creates a blueprint from a prompt ──────────────────────────────────
  await login(page, /Sign in as Alice/);
  await page.getByRole("button", { name: "+ New" }).click();
  await page.getByPlaceholder("Title (optional)").fill(title);
  await page
    .getByPlaceholder(/A sales overview with revenue KPIs/)
    .fill("A sales overview with revenue KPIs and a monthly trend");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.locator("tree-view")).toContainText("root");
  await expect(page.locator(".bp.active")).toContainText(title);

  // ── An operation: insert a widget under the root, then rename it (setLabel) ──
  await page.locator("tree-view .node").first().click();
  await page.getByPlaceholder("widget title (optional)").fill("Pulse");
  await page.getByRole("button", { name: "+ metric_card" }).click();
  await expect(page.locator("tree-view")).toContainText("Pulse");
  await page.locator("tree-view .node", { hasText: "Pulse" }).first().click();
  const titleInput = page.getByLabel("title", { exact: true });
  await expect(titleInput).toHaveValue("Pulse");
  await titleInput.fill("Revenue (30d)");
  await titleInput.press("Enter");
  await expect(page.locator("tree-view")).toContainText("Revenue (30d)");
  // the log records ONE title op, not a props patch
  await expect(page.locator("history-panel")).toContainText(
    /title n_[0-9a-f]{8} → Revenue \(30d\)/
  );

  // ── Bind it to a live tool (the server flow: remapProvider + bindProvider) ───
  const tools = page.getByLabel("bind to a live tool…");
  await expect(tools.locator("option", { hasText: "sales.summary" })).toHaveCount(1);
  await tools.selectOption("sales.summary");
  await expect(page.locator("tree-view .node", { hasText: "Revenue (30d)" }).first()).toContainText(
    "OPQ_"
  );

  // ── Preview: the compiled Blueprint drawn by loom-ui, live data over samples ──
  await page.locator(".seg", { hasText: "Preview" }).click();
  const canvas = page.locator("preview-canvas");
  await expect(canvas.locator("lu-kpi").first()).toBeVisible();
  await expect(canvas).toContainText("Revenue (30d)");
  await expect(page.getByText(/live · \d+ hydrated/)).toBeVisible();

  // ── Governance: presubmit, then name a SECOND user as approver ───────────────
  await page.getByRole("button", { name: "Run presubmit on head" }).click();
  await expect(page.locator("governance-panel")).toContainText("PASS");
  // the asker is not offered as an approver; Submit waits for one other person
  const gov = page.locator("governance-panel");
  await expect(gov.getByLabel("Alice")).toHaveCount(0);
  const submit = gov.getByRole("button", { name: /Submit for approval/ });
  await expect(submit).toBeDisabled();
  await gov.getByLabel("Bob").check();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(gov.locator(".approval")).toContainText("pending");
  // ...and the creator is never shown a vote button on her own request
  await expect(gov.getByRole("button", { name: "approve", exact: true })).toHaveCount(0);
  await expect(gov.getByRole("button", { name: "reject", exact: true })).toHaveCount(0);

  // ── Bob (a different principal, no access to the blueprint) approves ─────────
  const aliceToken = await token(request, "alice");
  const bobToken = await token(request, "bob");
  const lineages = (await (
    await request.get("/api/authoring/blueprints", {
      headers: { authorization: `Bearer ${aliceToken}` },
    })
  ).json()) as { blueprints: { id: string; title: string }[] };
  const lineage = lineages.blueprints.find((b) => b.title === title);
  expect(lineage, "the new blueprint is in alice's list").toBeDefined();
  const id = lineage?.id as string;
  const view = (await (
    await request.get(`/api/authoring/blueprints/${id}/governance`, {
      headers: { authorization: `Bearer ${aliceToken}` },
    })
  ).json()) as {
    approvals: { id: string; status: string; approvers: string[]; createdBy: string }[];
  };
  const approval = view.approvals.find((a) => a.status === "pending");
  expect(approval?.approvers).toEqual(["bob"]);
  expect(approval?.createdBy).toBe("alice");
  // the asker's own vote is refused by the server too (the same 404 a stranger gets)
  const own = await request.post(`/api/authoring/approvals/${approval?.id}/vote`, {
    headers: { authorization: `Bearer ${aliceToken}` },
    data: { decision: "approve" },
  });
  expect(own.status()).toBe(404);
  // Bob signs in to the authoring app: he does not see Alice's blueprint, but her request is in his
  // "Awaiting your approval" inbox, and he reviews the version and approves THROUGH THE UI.
  const bobContext = await browser.newContext({ baseURL });
  const bobPage = await bobContext.newPage();
  cspViolations(bobPage, violations);
  await login(bobPage, /Sign in as Bob/);
  await expect(bobPage.locator(".bp", { hasText: title })).toHaveCount(0);
  await bobPage.locator(".seg", { hasText: "Awaiting your approval" }).click();
  const inbox = bobPage.locator("approval-inbox");
  const entry = inbox.locator(".item", { hasText: title });
  await expect(entry).toBeVisible();
  await expect(entry).toContainText("from Alice");
  // opening it draws the bound version (approver-scoped preview; Bob cannot read the lineage)
  await entry.click();
  await expect(inbox.locator("preview-canvas lu-kpi").first()).toBeVisible();
  await expect(inbox).toContainText(title);
  expect(
    (
      await request.get(`/api/authoring/blueprints/${id}/preview`, {
        headers: { authorization: `Bearer ${bobToken}` },
      })
    ).status()
  ).toBe(404);
  await inbox.getByRole("button", { name: "approve", exact: true }).click();
  await expect(inbox.locator(".item", { hasText: title })).toHaveCount(0);
  await bobContext.close();
  // the vote landed: the approval is approved (read as Alice)
  const settled = (await (
    await request.get(`/api/authoring/blueprints/${id}/governance`, {
      headers: { authorization: `Bearer ${aliceToken}` },
    })
  ).json()) as { approvals: { id: string; status: string }[] };
  expect(settled.approvals.find((a) => a.id === approval?.id)?.status).toBe("approved");

  // ── Alice refreshes: approved -> promote -> publish ──────────────────────────
  await gov.getByRole("button", { name: /refresh/ }).click();
  await expect(gov.locator(".approval")).toContainText("approved");
  await gov.getByRole("button", { name: /Promote to production/ }).click();
  await expect(gov).toContainText("PRODUCTION");
  // Promotion mints the public link; the panel shows it. Publishing again is idempotent.
  const link = gov.locator(".publink a");
  await expect(link).toBeVisible();
  const href = (await link.getAttribute("href")) as string;
  expect(href).toMatch(/\/a\/[A-Za-z0-9_-]+$/);
  const again = await request.post(`/api/authoring/blueprints/${id}/publish`, {
    headers: { authorization: `Bearer ${aliceToken}` },
    data: {},
  });
  expect(((await again.json()) as { token: string }).token).toBe(href.split("/a/")[1]);

  // ── The public page: login-free, the compiled Blueprint, in two languages ────
  const publicContext = await browser.newContext({ baseURL });
  const pub = await publicContext.newPage();
  cspViolations(pub, violations);
  await pub.goto(href);
  await expect(pub.locator("public-dashboard h1")).toContainText(title);
  await expect(pub.locator("preview-canvas lu-kpi").first()).toBeVisible();
  await expect(pub.locator("preview-canvas")).toContainText("Revenue (30d)");
  // no studio chrome, no editor
  await expect(pub.locator("authoring-app")).toHaveCount(0);
  // the payload behind the page never names a provider, a tool or a script
  const payload = await request.get(`/api/authoring/public/${href.split("/a/")[1]}`);
  expect(payload.status()).toBe(200);
  const text = await payload.text();
  expect(text).not.toMatch(/sales\.summary|scriptRef|reshaping|"providers"/);
  expect(Object.keys(JSON.parse(text)).sort()).toEqual([
    "blueprint",
    "data",
    "inventory",
    "title",
    "versionHash",
  ]);

  // the stand-in `zz` catalogue translates "Revenue (30d)" (e2e/boot-server.ts)
  await pub.goto(`${href}?locale=zz`);
  await expect(pub.locator("preview-canvas")).toContainText("[human] Umsatz (30T)");
  await publicContext.close();
  expect(violations, "no Content-Security-Policy violation on any authoring page").toEqual([]);
});
