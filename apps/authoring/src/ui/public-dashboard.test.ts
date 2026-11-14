import { i18n } from "@genui/i18n/browser";
import { type Blueprint, blueprint$, cell, grid } from "@loomwork/blueprint-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicPayload } from "../api.js";
import type { PreviewCanvas } from "./preview-canvas.js";
import type { PublicDashboard } from "./public-dashboard.js";
import "./public-dashboard.js";

// The published page: it renders the COMPILED Blueprint the server sent, with the data hydrated
// under the publisher, and a language change is a refetch + handle.update (never a remount).

const HYD = "loom-ui.hydration";
const kpi = (id: string, handle: string, title: string) =>
  ({
    _tag: "Widget",
    id,
    kind: "Kpi",
    title,
    props: {},
    binding: { projectionId: HYD, path: `values.${handle}`, status: { path: `status.${handle}` } },
  }) as never;
const bp = (title: string): Blueprint =>
  blueprint$({
    id: "pub@1",
    title,
    projections: [HYD],
    layout: grid({
      columns: 12,
      children: [
        cell(6, kpi("a", "OPQ_a", title), { row: 1, column: 1 }),
        cell(6, kpi("b", "OPQ_b", "Orders"), { row: 1, column: 7 }),
      ],
    }),
  });
const payload = (title: string, withB: boolean): PublicPayload => ({
  title,
  versionHash: `sha256:${"b".repeat(64)}`,
  blueprint: bp(title),
  inventory: {
    handles: [
      { handle: "OPQ_a", priority: "P1" },
      { handle: "OPQ_b", priority: "P1" },
    ],
  },
  data: Object.fromEntries([
    ["OPQ_a", { type: "metric", value: 41, label: title }],
    ...(withB ? [["OPQ_b", { type: "metric", value: 7, label: "Orders" }]] : []),
  ]),
});

let calls: { url: string; lang: string | undefined }[];
let nextBody: () => { status: number; body: unknown };

beforeEach(() => {
  calls = [];
  history.pushState({}, "", "/a/tok_123");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url, lang: init?.headers?.["accept-language"] });
      const { status, body } = nextBody();
      return new Response(JSON.stringify(body), { status });
    })
  );
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  i18n.activate("en", {});
});

const mount = async (): Promise<PublicDashboard> => {
  const page = document.createElement("public-dashboard") as PublicDashboard;
  document.body.append(page);
  await vi.waitFor(() => expect(page.shadowRoot?.querySelector("preview-canvas")).not.toBeNull());
  const canvas = page.shadowRoot?.querySelector("preview-canvas") as PreviewCanvas;
  await canvas.updateComplete;
  return page;
};
const canvasOf = (page: PublicDashboard): PreviewCanvas =>
  page.shadowRoot?.querySelector("preview-canvas") as PreviewCanvas;

describe("public-dashboard", () => {
  it("fetches /api/authoring/public/:token in the visitor's language and draws the compiled Blueprint", async () => {
    nextBody = () => ({ status: 200, body: payload("Revenue board", true) });
    const page = await mount();
    expect(calls).toEqual([{ url: "/api/authoring/public/tok_123", lang: "en" }]);
    expect(page.shadowRoot?.querySelector("h1")?.textContent).toBe("Revenue board");
    const drawn = canvasOf(page).rendered as HTMLElement;
    expect(drawn.querySelectorAll("[data-widget-id]")).toHaveLength(2);
    expect(drawn.querySelector('[data-widget-id="a"] lu-kpi')).not.toBeNull();
  });

  it("a handle the publisher's hydrate returned nothing for is 'no data', not a spinner or an error", async () => {
    nextBody = () => ({ status: 200, body: payload("Revenue board", false) });
    const page = await mount();
    const canvas = canvasOf(page);
    expect(canvas.data.values).toHaveProperty("OPQ_a");
    expect(canvas.data.empty).toEqual(["OPQ_b"]);
    expect(canvas.data.pending ?? []).toEqual([]);
  });

  it("a locale switch refetches and lands the translated Blueprint with handle.update: the same elements survive", async () => {
    nextBody = () => ({ status: 200, body: payload("Revenue board", true) });
    const page = await mount();
    const drawn = canvasOf(page).rendered as HTMLElement;
    const hostA = drawn.querySelector('[data-widget-id="a"]');
    expect(hostA).not.toBeNull();

    nextBody = () => ({ status: 200, body: payload("Umsatz-Tafel", true) });
    i18n.activate("de", {});
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ url: "/api/authoring/public/tok_123", lang: "de" });
    await vi.waitFor(() =>
      expect(page.shadowRoot?.querySelector("h1")?.textContent).toBe("Umsatz-Tafel")
    );
    await canvasOf(page).updateComplete;
    expect(canvasOf(page).rendered?.querySelector('[data-widget-id="a"]')).toBe(hostA);
  });

  it("an unknown token shows the server's message and draws nothing", async () => {
    nextBody = () => ({ status: 404, body: { error: "page not found" } });
    const page = document.createElement("public-dashboard") as PublicDashboard;
    document.body.append(page);
    await vi.waitFor(() => expect(page.shadowRoot?.textContent).toContain("page not found"));
    expect(page.shadowRoot?.querySelector("preview-canvas")).toBeNull();
  });
});
