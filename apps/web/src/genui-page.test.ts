import { type Blueprint, blueprint$, cell, grid } from "@loomwork/blueprint-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every subscription any module makes through the i18n hook, so a leak is countable.
const subs = vi.hoisted(
  () => [] as { listener: () => void; unsub: () => void; released: boolean }[]
);
vi.mock("@genui/i18n/browser", async (importOriginal) => {
  const m = await importOriginal<typeof import("@genui/i18n/browser")>();
  return {
    ...m,
    initLocale: async () => "en",
    onLocaleChange: (listener: () => void) => {
      const entry = { listener, released: false, unsub: () => {} };
      entry.unsub = () => {
        entry.released = true;
      };
      subs.push(entry);
      return entry.unsub;
    },
  };
});

import type { GenuiPage } from "./genui-page.js";
import "./genui-page.js";

class FakeIO {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
}

const HYD = "loom-ui.hydration";
const kpi = {
  _tag: "Widget",
  id: "k",
  kind: "Kpi",
  title: "K",
  props: {},
  binding: { projectionId: HYD, path: "values.h-k", status: { path: "status.h-k" } },
} as never;
const bp: Blueprint = blueprint$({
  id: "d@v1",
  title: "Dash",
  projections: [HYD],
  layout: grid({ columns: 12, children: [cell(12, kpi, { row: 1, column: 1, rowSpan: 2 })] }),
});
const ownFilter = {
  name: "tier",
  label: "tier",
  kind: "string",
  control: "param",
  required: false,
  appliesTo: ["k"],
  scope: "widget",
};
const pageBody = (over: Record<string, unknown> = {}) => ({
  dashboardId: "d",
  requiresViewerToken: false,
  blueprint: bp,
  inventory: {
    experienceId: "d",
    versionHash: "v1",
    handles: [{ handle: "h-k", priority: "P0", params: [], revision: "r" }],
  },
  dashboard: { title: "Dash", filters: { dashboard: [], byComponent: { k: [ownFilter] } } },
  layout: { blueprintId: "d", title: "Dash", components: [] },
  ...over,
});

let hydrateStatus = 200;
let page: Record<string, unknown> | { notFound: true } | { archived: true };
beforeEach(() => {
  subs.length = 0;
  hydrateStatus = 200;
  page = pageBody();
  vi.stubGlobal("IntersectionObserver", FakeIO);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/hydrate"))
        return new Response(JSON.stringify({ batchId: "b", results: [] }), {
          status: hydrateStatus,
        });
      if ("notFound" in page) return new Response("{}", { status: 404 });
      if ("archived" in page)
        return new Response(JSON.stringify({ error: "archived", archived: true }), { status: 410 });
      return new Response(JSON.stringify(page), { status: 200 });
    })
  );
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const mount = async (): Promise<GenuiPage> => {
  const el = document.createElement("genui-page") as GenuiPage;
  el.token = "tok";
  document.body.append(el);
  await vi
    .waitFor(() => {
      const root = el.shadowRoot;
      expect(root?.querySelector("dashboard-canvas, legacy-notice")).not.toBeNull();
    })
    .catch(async () => {
      // An error message is also a settled state.
      await vi.waitFor(() => expect(el.shadowRoot?.textContent).not.toContain("Loading"));
    });
  return el;
};

describe("genui-page document subscriptions", () => {
  it("subscribes on connect, not in the constructor, and releases every one on disconnect", async () => {
    const el = document.createElement("genui-page") as GenuiPage;
    expect(subs).toHaveLength(0); // constructing subscribes to nothing
    document.body.append(el);
    await el.updateComplete;
    expect(subs.length).toBeGreaterThan(0);
    el.remove();
    expect(subs.filter((s) => !s.released)).toEqual([]);
  });

  it("a load still in flight at disconnect is discarded and creates no hydration", async () => {
    let release: (r: Response) => void = () => {};
    (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (url: string) =>
        new Promise<Response>((r) => {
          if (url.includes("/hydrate")) r(new Response("{}", { status: 200 }));
          else release = r;
        })
    );
    const el = document.createElement("genui-page") as GenuiPage;
    el.token = "tok";
    document.body.append(el);
    await vi.waitFor(() => expect(release).not.toBe(undefined));
    await vi.waitFor(() =>
      expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(1)
    );
    el.remove();
    release(new Response(JSON.stringify(page), { status: 200 }));
    await new Promise((r) => setTimeout(r, 20));
    expect((el as unknown as { hydration: unknown }).hydration).toBeNull();
    expect((el as unknown as { wire: unknown }).wire).toBeNull();
  });

  it("a locale change after disconnect does not re-fetch the page", async () => {
    const el = await mount();
    const calls = (fetch as unknown as { mock: { calls: unknown[] } }).mock.calls;
    el.remove();
    const before = calls.length;
    // The real hook never calls a released listener.
    for (const s of subs) if (!s.released) s.listener();
    expect(calls.length).toBe(before);
  });
});

describe("genui-page (the public embed surface)", () => {
  it("shows a widget's own filter without any wiring: the canvas derives it from the wire", async () => {
    const el = await mount();
    const canvas = el.shadowRoot?.querySelector("dashboard-canvas") as HTMLElement;
    const frame = await vi.waitFor(() => {
      const f = canvas.shadowRoot?.querySelector('[data-widget-id="k"] > widget-frame');
      expect(f).not.toBeNull();
      return f as HTMLElement & { updateComplete: Promise<unknown> };
    });
    await frame.updateComplete;
    expect(frame.shadowRoot?.querySelector('button[title="Filter this widget"]')).not.toBeNull();
  });

  it("a legacy row shows the localized not-converted notice, not 'page not found'", async () => {
    page = pageBody({ blueprint: undefined, inventory: undefined, dashboard: undefined });
    const el = await mount();
    expect(el.shadowRoot?.querySelector("legacy-notice")).not.toBeNull();
    expect(el.shadowRoot?.textContent).not.toContain("page not found");
    const notice = el.shadowRoot?.querySelector("legacy-notice") as HTMLElement & {
      updateComplete: Promise<unknown>;
    };
    await notice.updateComplete;
    // An anonymous reader cannot ask an agent: the studio's call to action must not appear.
    expect(notice.shadowRoot?.textContent).toContain("is not available");
    expect(notice.shadowRoot?.textContent).not.toContain("ask the agent");
  });

  it("a 410 archived page shows the notice, not 'page not found'", async () => {
    page = { archived: true };
    const el = await mount();
    const notice = el.shadowRoot?.querySelector("legacy-notice") as HTMLElement & {
      updateComplete: Promise<unknown>;
    };
    expect(notice).not.toBeNull();
    await notice.updateComplete;
    expect(el.shadowRoot?.textContent).not.toContain("page not found");
    expect(notice.shadowRoot?.textContent).toContain("is not available");
    expect(el.shadowRoot?.querySelector(".msg")).toBeNull();
  });

  it("a missing page is an error message", async () => {
    page = { notFound: true };
    const el = await mount();
    expect(el.shadowRoot?.querySelector(".msg")?.textContent).toContain("page not found");
  });

  it("a refused hydrate request errors the widget instead of feeding the body to the loader", async () => {
    hydrateStatus = 500;
    const el = await mount();
    const canvas = el.shadowRoot?.querySelector("dashboard-canvas") as HTMLElement;
    await vi.waitFor(() => {
      const f = canvas.shadowRoot?.querySelector(
        '[data-widget-id="k"] > widget-frame'
      ) as HTMLElement | null;
      expect(f?.shadowRoot?.querySelector(".error")).not.toBeNull();
    });
  });
});
