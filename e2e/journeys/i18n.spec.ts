import { expect, test } from "@playwright/test";

// Localization, end to end through the real browser: catalogue fetched at runtime
// from the server, negotiated against the request, applied before paint, and
// switchable live.
//
// The locale under test is `en-XA`, the generated pseudo-locale (global-setup runs
// `pnpm i18n:pseudo`). It brackets and accents every translated string — "Publish"
// becomes "[Þúƃłíšĥ··]" — which makes two things assertable that a real translation
// could not: that a string WAS translated, and that a string was NOT.

/** Pseudo-localized copy: bracketed, with the length-expansion padding. */
const PSEUDO = /\[.*·+\]/;

test("the ?locale= override renders the app in that locale", async ({ page }) => {
  await page.goto("/?locale=en-XA");

  // The demo user's name is DATA and must survive verbatim...
  await expect(page.getByRole("button", { name: /Alice/ })).toBeVisible();
  // ...while the chrome around it is translated. Every demo identity carries an
  // access line, so this matches one per user — assert on the count, not on one.
  await expect(page.getByText("Access: all regions")).toHaveCount(0);
  await expect(page.getByText(/\[Áççéšš/).first()).toBeVisible();

  // <html lang> follows the locale — assistive tech and hyphenation key off it.
  await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
});

test("defaults to English when nothing asks for another locale", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Access: all regions")).toBeVisible();
  await expect(page.getByText(PSEUDO)).toHaveCount(0);
});

test("the language picker switches locale and persists the choice", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Alice/ }).click();
  await expect(page.getByText("Your workspaces")).toBeVisible();

  // The picker is always rendered; here it is enabled, because there is a genuine
  // choice — en plus the generated pseudo-locale.
  const picker = page.locator("genui-locale-picker select");
  await expect(picker).toBeEnabled();
  await expect(picker).toBeVisible();
  await picker.selectOption("en-XA");

  // Switching re-renders in place: no reload, and the already-mounted shell follows.
  await expect(page.getByText("Your workspaces")).toHaveCount(0);
  await expect(page.getByText(/\[Ýóúř ŵóřķšþáçéš/)).toBeVisible();

  // The choice is remembered without a ?locale= in the URL.
  await page.reload();
  await expect(page.getByText(/\[Ýóúř ŵóřķšþáçéš/)).toBeVisible();
  expect(new URL(page.url()).searchParams.get("locale")).toBeNull();
});

test("an untranslated string falls back to English rather than going blank", async ({ page }) => {
  // Serve a catalogue that translates exactly one of the two strings asserted below.
  await page.route("**/locales/en-XA.json", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ "Your workspaces": "[ŤŘÁÑŠŁÁŤÉÐ]" }),
    })
  );
  await page.goto("/?locale=en-XA");
  await page.getByRole("button", { name: /Alice/ }).click();

  await expect(page.getByText("[ŤŘÁÑŠŁÁŤÉÐ]")).toBeVisible();
  // Absent from that catalogue, so it must render as its own English source.
  await expect(page.getByText("Console")).toBeVisible();
});

test("the API localizes its errors from Accept-Language", async ({ request }) => {
  const english = await request.get("/api/public/pages/definitely-not-a-token");
  expect(await english.json()).toEqual({ error: "page not found" });

  const pseudo = await request.get("/api/public/pages/definitely-not-a-token", {
    headers: { "accept-language": "en-XA" },
  });
  expect(((await pseudo.json()) as { error: string }).error).toMatch(PSEUDO);
});

test("locale files are served as JSON, and an unknown one is an empty catalogue", async ({
  request,
}) => {
  const manifest = await request.get("/locales/index.json");
  expect(await manifest.json()).toEqual({ locales: expect.arrayContaining(["en", "en-XA"]) });

  // The listing must never be cached: it is how a client learns a language exists,
  // so a stale one hides a newly shipped locale from the picker.
  expect(manifest.headers()["cache-control"]).toContain("no-cache");

  // Not a 404 falling through to the SPA's index.html — the client would try to
  // JSON.parse that. An unknown locale is simply an empty catalogue: English.
  // (`zz` is taken — the content journey uses it, see e2e/boot-server.ts.)
  const unknown = await request.get("/locales/qq.json");
  expect(unknown.headers()["content-type"]).toContain("application/json");
  expect(await unknown.json()).toEqual({});
});
