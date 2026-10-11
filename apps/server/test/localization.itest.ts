import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { messageOf } from "@genui/i18n";
import type { GenerateResponse, RefineResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getHead } from "../app/store/dashboards";
import { expectNoLegacyLayout } from "./noLayout";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

/**
 * The German a translator would hand back for the OFFLINE composer's deterministic
 * dashboard. Prefixed so an assertion failure names the tier that produced the text.
 */
const DE = {
  // The neutral lines a viewer reads in place of the owner's words (provider-privacy rulings).
  "Generated dashboard": "[de] Dashboard erstellt",
  "Updated the dashboard": "[de] Dashboard aktualisiert",
  "This widget is not part of this dashboard": "[de] Dieses Widget gehört nicht zum Dashboard",
  "Sales & Inventory Overview": "[de] Verkaufs- und Bestandsübersicht",
  "Revenue & Orders — daily": "[de] Umsatz & Bestellungen",
  "Revenue (30d)": "[de] Umsatz (30T)",
  "Top-seller stock health": "[de] Lagerbestand der Topseller",
  "Stockout risk": "[de] Fehlbestandsrisiko",
  "Revenue by region (30d)": "[de] Umsatz nach Region",
  "Top products (30d)": "[de] Top-Produkte",
  Revenue: "[de] Umsatz",
  Orders: "[de] Bestellungen",
  "Gross revenue": "[de] Bruttoumsatz",
  SKU: "[de] SKU",
  Product: "[de] Produkt",
  Warehouse: "[de] Lager",
  Region: "[de] Region",
  Qty: "[de] Menge",
  "Reorder at": "[de] Nachbestellen bei",
  Category: "[de] Kategorie",
  Units: "[de] Einheiten",
  // The agent's own prose. Deterministic offline, so it is a stable key.
  "Standard sales & inventory dashboard. (Offline fallback — Gemini was unavailable, so I built a standard sales & inventory overview. Refine it or retry when the model is back.)":
    "[de] Standard-Dashboard.",
  "Filtered widgets to EMEA. (Offline fallback — Gemini was unavailable, so I built a standard sales & inventory overview. Refine it or retry when the model is back.)":
    "[de] Auf EMEA gefiltert.",
};

// Localization over the REAL HTTP surface.
//
// The bug this exists for: localizing the READ paths is not enough. A generate, a
// refine, a remap and a layout patch all RETURN the artifact they just produced and
// the client renders from that response, so each one is its own chance to forget.
// These walk the content-bearing endpoints and assert every one of them honours the
// request's locale — so a NEW endpoint that returns a layout and forgets is caught
// here rather than by someone looking at an English dashboard.
//
// The server runs against a FIXTURE catalogue in a temp directory, which is the
// whole point of the design: a locale file is the only input, so a test can supply
// one and no model is involved anywhere.

let baseUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;

/** The same client, but asking for German. */
function inGerman(token: string): ApiClient {
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "accept-language": "de",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const client = call as ApiClient;
  client.json = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await call(method, path, body);
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
  return client;
}

let de: ApiClient;
let token: string;

beforeAll(async () => {
  const localesDir = fs.mkdtempSync(path.join(os.tmpdir(), "genui-i18n-"));
  // locale = folder, namespace = file name (PRD §15, §17).
  fs.mkdirSync(path.join(localesDir, "de"), { recursive: true });
  fs.mkdirSync(path.join(localesDir, "en"), { recursive: true });
  fs.writeFileSync(path.join(localesDir, "de", "genui.json"), JSON.stringify(DE), "utf8");
  // The SOURCE catalogue too: the client-report endpoint validates incoming keys
  // against it, so with no en.json it would (correctly, fail-closed) reject
  // everything — including the keys this suite expects to be accepted.
  fs.writeFileSync(
    path.join(localesDir, "en", "genui.json"),
    JSON.stringify({ Publish: "Publish" }),
    "utf8"
  );
  const server = await startTestServer({ localesDir });
  baseUrl = server.baseUrl;
  close = server.close;
  token = await login(baseUrl, "alice");
  alice = apiClient(baseUrl, token);
  de = inGerman(token);
}, 60_000);

afterAll(async () => {
  await close?.();
});

/** Every title in a response's compiled Blueprint — the text a viewer actually reads. */
const titles = (res: { blueprint?: unknown }): string[] => {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    if (v === null || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (k === "title" && typeof x === "string") out.push(messageOf(x));
      else walk(x);
    }
  };
  walk(res.blueprint);
  if (out.length === 0) throw new Error("the response carries no Blueprint titles"); // not vacuous
  return out;
};

const allLocalized = (values: string[]): boolean =>
  values.filter((v) => v !== "").every((v) => v.startsWith("[de] "));

describe("a locale reaches every response that carries generated content", () => {
  let dashboardId: string;

  it("POST /api/generate — the client renders from THIS, not from a re-read", async () => {
    const res = await de.json<GenerateResponse & { data?: Record<string, unknown> }>(
      "POST",
      "/api/generate",
      { prompt: "sales and inventory overview", requestId: `i18n-${Date.now()}` }
    );
    dashboardId = res.dashboardId;

    expectNoLegacyLayout(res, "POST /api/generate");
    expect(allLocalized(titles(res))).toBe(true);
    // The agent's own words land in the chat panel next to the dashboard.
    expect(res.agentSummary).toMatch(/^\[de] /);
  });

  it("GET /api/dashboards/:id", async () => {
    const res = await de.json<{ blueprint?: unknown }>("GET", `/api/dashboards/${dashboardId}`);
    expectNoLegacyLayout(res, "GET /api/dashboards/:id");
    expect(allLocalized(titles(res))).toBe(true);
  });

  it("POST /api/hydrate — the measure names behind the labels and headers", async () => {
    const layout = (await getHead(dashboardId))?.layout;
    if (layout === undefined) throw new Error("no head");
    const requests = layout.components
      .filter((c) => c.opaqueHandle !== undefined)
      .map((c) => ({ componentId: c.id, opaqueHandle: c.opaqueHandle!, priority: "P0" as const }));

    const res = await de.json<{ results: { data?: Record<string, unknown> }[] }>(
      "POST",
      "/api/hydrate",
      { dashboardId, blueprintId: dashboardId, batchId: "b", requests }
    );
    const table = res.results.map((r) => r.data).find((d) => d?.type === "table") as
      | { columns: string[] }
      | undefined;
    expect(table?.columns.every((c) => c.startsWith("[de] "))).toBe(true);
  });

  it("POST /api/dashboards/:id/refine", async () => {
    const res = await de.json<RefineResponse>("POST", `/api/dashboards/${dashboardId}/refine`, {
      prompt: "focus on EMEA",
      requestId: `i18n-refine-${Date.now()}`,
    });
    expectNoLegacyLayout(res, "POST refine");
    // The refine answer carries its data and summary; the page text is the head's wire, re-read.
    const head = await de.json<{ blueprint?: unknown }>("GET", `/api/dashboards/${dashboardId}`);
    expect(allLocalized(titles(head))).toBe(true);
    expect(res.agentSummary).toMatch(/^\[de] /);
  });

  it("GET /api/dashboards/:id/checkpoints — the history drawer", async () => {
    const res = await de.json<{ checkpoints: { label: string }[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/checkpoints`
    );
    expect(res.checkpoints.length).toBeGreaterThan(0);
    // The drawer lists labels; the stored layout (whose title it used to render) is not served.
    expectNoLegacyLayout(res, "GET checkpoints");
  });

  it("PATCH /api/dashboards/:id/layout", async () => {
    const layout = (await getHead(dashboardId))?.layout;
    if (layout === undefined) throw new Error("no head");
    const res = await de.json<{ blueprint?: unknown }>(
      "PATCH",
      `/api/dashboards/${dashboardId}/layout`,
      { ops: [{ op: "move", componentId: layout.components[0].id, x: 0, y: 0 }] }
    );
    expectNoLegacyLayout(res, "PATCH layout");
    expect(allLocalized(titles(res))).toBe(true);
  });

  it("never puts a raw localization key on the wire, in any locale", async () => {
    // PRD Invariant 4. A stored layout may hold { key, defaultMessage } messages;
    // what a client receives is always plain text. Asserted over the RESPONSE
    // BODIES rather than per field, because a field is what gets forgotten.
    for (const client of [alice, de]) {
      const bodies = await Promise.all(
        [`/api/dashboards/${dashboardId}`, `/api/dashboards/${dashboardId}/checkpoints`].map(
          async (path) => (await client("GET", path)).text()
        )
      );
      for (const body of bodies) {
        expect(body).not.toContain('"kind":"localized"');
        expect(body).not.toContain('"defaultMessage"');
      }
    }
  });

  it("leaves English alone when nothing asks for another language", async () => {
    const res = await alice.json<{ blueprint?: unknown }>("GET", `/api/dashboards/${dashboardId}`);
    expect(titles(res).some((t) => t.startsWith("[de] "))).toBe(false);
  });
});

describe("the client gap reporter's ingest endpoint", () => {
  const post = (body: unknown): Promise<Response> =>
    fetch(`${baseUrl}/api/observability/localization`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("takes a report with no session at all", async () => {
    // A published page has no login, and its readers are exactly the ones whose
    // language is most likely to be missing.
    const res = await post({ locale: "de", events: [{ kind: "key_missing", key: "Publish" }] });
    expect(res.status).toBe(204);
  });

  it("shrugs off a malformed body rather than failing", async () => {
    for (const body of [{}, { locale: 5 }, { locale: "de", events: "nope" }, { events: [null] }]) {
      expect((await post(body)).status).toBe(204);
    }
  });

  it("does not let an unauthenticated caller invent catalogue keys", async () => {
    // The body is untrusted. Keys are checked against the SOURCE catalogue, so a
    // report can only name a string this build ships — an attacker cannot flood
    // the report with fabricated entries to bury the real gaps.
    await alice("POST", "/api/admin/localization/reset");
    await post({
      locale: "de",
      events: [
        { kind: "key_missing", key: "Publish" },
        { kind: "key_missing", key: "totally-made-up-key-4f3a" },
      ],
    });
    const report = await alice.json<{ top: { key: string }[] }>("GET", "/api/admin/localization");
    const keys = report.top.map((a) => a.key);
    expect(keys).toContain("Publish");
    expect(keys).not.toContain("totally-made-up-key-4f3a");
  });
});

describe("the neutral lines a viewer reads are catalogue strings, in the viewer's language", () => {
  it("GET /chat for a review-share viewer in German", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a prompt only the owner reads",
      requestId: "loc-neutral",
    });
    const { token: share } = await alice.json<{ token: string }>(
      "POST",
      `/api/dashboards/${gen.dashboardId}/share`,
      { mode: "live", access: "review" }
    );
    const bob = await login(baseUrl, "bob");
    const res = await fetch(`${baseUrl}/api/dashboards/${gen.dashboardId}/chat`, {
      headers: { authorization: `Bearer ${bob}`, "x-share-token": share, "accept-language": "de" },
    });
    const { messages } = (await res.json()) as { messages: { text: string }[] };
    const texts = messages.map((m) => m.text);
    expect(texts).toContain("[de] Dashboard erstellt");
    expect(texts).toContain("[de] Dashboard aktualisiert");
    expect(JSON.stringify(texts)).not.toContain("a prompt only the owner reads");
  });
});

describe("a widget error is its public code's catalogue text, in the reader's language", () => {
  it("POST /api/hydrate in German: a handle the dashboard does not bind", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "error text in German",
      requestId: "loc-error-code",
    });
    const res = await de.json<{
      results: { status: string; errorCode?: string; error?: string }[];
    }>("POST", "/api/hydrate", {
      dashboardId: gen.dashboardId,
      batchId: "loc-err",
      requests: [{ componentId: "ghost", opaqueHandle: "OPQ_999", priority: "P0" }],
    });
    expect(res.results[0]).toMatchObject({
      status: "ERROR",
      errorCode: "unknown-handle",
      error: "[de] Dieses Widget gehört nicht zum Dashboard",
    });
    expect(res.results[0].error).not.toMatch(/handle "/);
  });
});
