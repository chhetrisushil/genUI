import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it } from "vitest";
import type { DashboardPayload } from "./payload";
import {
  DASHBOARD_DATA_TOOL,
  DASHBOARD_HOST_MIME_TYPE,
  DASHBOARD_HOST_TEMPLATE,
  DASHBOARD_HOST_URI,
  TemplateDriftError,
  dashboardHostPin,
  verifyDashboardHostPin,
} from "./template";

// The template is the one piece of genUI that runs INSIDE a host's iframe, where
// nothing else can observe it. So drive the real markup in jsdom: mount it,
// deliver a payload the way the extension does, and assert on the rendered DOM.

const PAYLOAD: DashboardPayload = {
  kind: "genui.dashboard",
  token: "tok_1",
  source: "studio",
  title: "Q3 sales",
  version: "ckpt_1",
  fetchedAt: "2026-08-08T09:00:00.000Z",
  locale: "en",
  strings: {
    refresh: "Refresh",
    untitled: "genUI dashboard",
    empty: "This dashboard has no widgets.",
    refreshFailed: "Could not refresh — the dashboard's data source did not respond.",
    meta: "3 widgets · live data 09:30",
  },
  widgets: [
    {
      id: "m",
      type: "metric_card",
      title: "Revenue",
      span: 4,
      data: { type: "metric", value: 10_700_000, unit: "USD", deltaPct: 4.2 },
    },
    {
      id: "t",
      type: "timeseries_chart",
      title: "Trend",
      span: 8,
      data: {
        type: "timeseries",
        series: [
          {
            label: "revenue",
            points: [
              { timestamp: "2026-07-01T00:00:00.000Z", value: 100 },
              { timestamp: "2026-07-08T00:00:00.000Z", value: 140 },
            ],
          },
        ],
      },
    },
    {
      id: "b",
      type: "bar_chart",
      title: "By region",
      span: 6,
      data: { type: "bars", bars: [{ label: "EMEA", value: 12 }] },
    },
    {
      id: "tbl",
      type: "data_table",
      title: "Top products",
      span: 6,
      data: { type: "table", columns: ["sku", "units"], rows: [["A-1", 42]] },
    },
    { id: "n", type: "note", span: 12, text: "Signed off by finance." },
    {
      id: "x",
      type: "controls",
      span: 12,
      unavailable: "interactive controls are not available in chat",
    },
  ],
};

interface Harness {
  dom: JSDOM;
  /** Messages the View posted to its host, in order. */
  outbound: Record<string, unknown>[];
  /** Reply to a request the View made, the way a host would. */
  reply(id: number, result: unknown): void;
  /** Deliver a tool result, the way a host does after a UI tool call. */
  deliver(payload: unknown): void;
  doc: Document;
}

const open: JSDOM[] = [];

function mount(): Harness {
  const outbound: Record<string, unknown>[] = [];
  const dom = new JSDOM(DASHBOARD_HOST_TEMPLATE, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
  });
  open.push(dom);
  const win = dom.window as unknown as Window & typeof globalThis;
  // The template posts to window.parent; in jsdom that is the window itself.
  (win as unknown as { parent: unknown }).parent = {
    postMessage: (msg: Record<string, unknown>) => outbound.push(msg),
  };
  // Re-run the inline script now that `parent` is a spy (the document has
  // already parsed once, so evaluate the same source against the live window).
  const source = dom.window.document.querySelector("script")?.textContent ?? "";
  dom.window.eval(source);

  const post = (message: unknown): void => {
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: message }));
  };
  return {
    dom,
    outbound,
    doc: dom.window.document,
    reply: (id, result) => post({ jsonrpc: "2.0", id, result }),
    deliver: (payload) =>
      post({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: payload },
      }),
  };
}

afterEach(() => {
  for (const dom of open.splice(0)) dom.window.close();
});

describe("dashboard-host template", () => {
  it("opens the MCP Apps handshake with the params the SDK sends", () => {
    const h = mount();
    const init = h.outbound.find((m) => m.method === "ui/initialize");
    expect(init).toBeDefined();
    // The reference SDK sends { appInfo, appCapabilities, protocolVersion }.
    // `clientInfo` is NOT the field name — a host validating the request schema
    // rejects the handshake, and a rejected handshake is indistinguishable from
    // a template that simply never rendered.
    expect(init?.params).toMatchObject({
      appInfo: { name: expect.any(String), version: expect.any(String) },
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
      protocolVersion: "2026-01-26",
    });
    expect(init?.params).not.toHaveProperty("clientInfo");
  });

  it("answers a host ping, so it is never mistaken for a dead view", () => {
    const h = mount();
    h.dom.window.dispatchEvent(
      new h.dom.window.MessageEvent("message", {
        data: { jsonrpc: "2.0", id: 99, method: "ping", params: {} },
      })
    );
    expect(h.outbound.find((m) => m.id === 99)).toEqual({ jsonrpc: "2.0", id: 99, result: {} });
  });

  it("renders every canonical shape from a delivered payload", () => {
    const h = mount();
    h.deliver(PAYLOAD);

    expect(h.doc.getElementById("title")?.textContent).toBe("Q3 sales");
    const cards = h.doc.querySelectorAll("#grid .card");
    expect(cards.length).toBe(PAYLOAD.widgets.length);

    // metric — compact formatting, unit and delta
    expect(h.doc.querySelector(".metric-value")?.textContent).toBe("10.7M");
    expect(h.doc.querySelector(".metric-unit")?.textContent).toBe("USD");
    expect(h.doc.querySelector(".delta")?.textContent).toContain("4.2%");
    // timeseries — one path per series, drawn as SVG
    expect(h.doc.querySelectorAll("#grid svg path").length).toBe(1);
    // bars / table / note / unavailable
    expect(h.doc.querySelector(".bar-label")?.textContent).toBe("EMEA");
    expect([...h.doc.querySelectorAll("th")].map((n) => n.textContent)).toEqual(["sku", "units"]);
    expect(h.doc.querySelector(".note")?.textContent).toBe("Signed off by finance.");
    expect(
      [...h.doc.querySelectorAll(".empty")].some((n) => /interactive/.test(n.textContent ?? ""))
    ).toBe(true);

    // span drives the 12-column grid placement
    expect((cards[0] as HTMLElement).style.gridColumn).toBe("span 4");
  });

  it("scales a secondary-axis series against its own extent", () => {
    const h = mount();
    const points = (scale: number) => [
      { timestamp: "2026-07-01T00:00:00.000Z", value: 0 * scale },
      { timestamp: "2026-07-08T00:00:00.000Z", value: 100 * scale },
    ];
    h.deliver({
      ...PAYLOAD,
      widgets: [
        {
          id: "t",
          type: "timeseries_chart",
          span: 12,
          data: {
            type: "timeseries",
            series: [
              { label: "Revenue", unit: "USD", axis: "left", points: points(10_000) },
              { label: "Orders", unit: "orders", axis: "right", points: points(1) },
            ],
          },
        },
      ],
    });

    // Same shape, wildly different magnitudes: on one scale the second line would
    // be pinned to the baseline. Per-axis scaling makes the two paths identical.
    const paths = [...h.doc.querySelectorAll("#grid svg path")].map((p) => p.getAttribute("d"));
    expect(paths).toHaveLength(2);
    expect(paths[0]).toBe(paths[1]);
    // …and the right-hand axis is labelled in the second series' own units.
    const right = [...h.doc.querySelectorAll('svg text[data-axis="right"]')].map(
      (n) => n.textContent
    );
    expect(right).toContain("100");
    expect(h.doc.querySelector(".legend")?.textContent).toContain("right");
  });

  it("never interprets payload values as markup", () => {
    const h = mount();
    h.deliver({
      ...PAYLOAD,
      title: "<img src=x onerror=alert(1)>",
      widgets: [{ id: "n", type: "note", span: 12, text: "<script>alert(2)</script>" }],
    });
    expect(h.doc.querySelectorAll("#grid img").length).toBe(0);
    expect(h.doc.getElementById("title")?.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(h.doc.querySelector(".note")?.textContent).toBe("<script>alert(2)</script>");
  });

  it("ignores a payload that is not a genUI dashboard", () => {
    const h = mount();
    h.deliver({ kind: "something.else", widgets: [] });
    expect(h.doc.querySelectorAll("#grid .card").length).toBe(0);
  });

  it("refreshes through the ambient data tool, echoing the token", () => {
    const h = mount();
    h.deliver(PAYLOAD);
    h.outbound.length = 0;
    (h.doc.getElementById("refresh") as HTMLButtonElement).click();

    const call = h.outbound.find((m) => m.method === "tools/call");
    expect(call).toBeDefined();
    const params = call?.params as { name: string; arguments: { token: string } };
    expect(params.name).toBe(DASHBOARD_DATA_TOOL);
    expect(params.arguments.token).toBe("tok_1");
  });

  it("adopts a refreshed payload as a complete replacement", async () => {
    const h = mount();
    h.deliver(PAYLOAD);
    (h.doc.getElementById("refresh") as HTMLButtonElement).click();
    const call = h.outbound.find((m) => m.method === "tools/call");
    h.reply(call?.id as number, {
      structuredContent: {
        ...PAYLOAD,
        widgets: [{ ...PAYLOAD.widgets[0], data: { type: "metric", value: 12_000_000 } }],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.doc.querySelectorAll("#grid .card").length).toBe(1);
    expect(h.doc.querySelector(".metric-value")?.textContent).toBe("12M");
  });

  it("reports its height so the host can size the iframe", () => {
    const h = mount();
    h.deliver(PAYLOAD);
    expect(h.outbound.some((m) => m.method === "ui/notifications/size-changed")).toBe(true);
  });
});

describe("content pinning", () => {
  it("is self-contained — no external origins to fetch from", () => {
    const external = DASHBOARD_HOST_TEMPLATE.match(/https?:\/\/[^"'\s)]+/g) ?? [];
    // The SVG namespace is a declared XML namespace, not a fetch.
    expect(external.filter((url) => url !== "http://www.w3.org/2000/svg")).toEqual([]);
    expect(DASHBOARD_HOST_TEMPLATE).not.toContain("eval(");
    expect(DASHBOARD_HOST_TEMPLATE).not.toContain("innerHTML");
  });

  it("declares the URI and MIME type the extension requires", () => {
    expect(DASHBOARD_HOST_URI.startsWith("ui://")).toBe(true);
    expect(DASHBOARD_HOST_MIME_TYPE).toBe("text/html;profile=mcp-app");
  });

  it("pins by content, using loom's ingress hash so a reader recomputes the same value", () => {
    expect(dashboardHostPin()).toMatch(/^fnv1a64:[0-9a-f]{16}$/);
    expect(verifyDashboardHostPin(dashboardHostPin())).toBe(dashboardHostPin());
  });

  it("refuses to serve markup that drifted from the reviewed pin", () => {
    const drifted = `${DASHBOARD_HOST_TEMPLATE}<!-- unreviewed -->`;
    expect(() => verifyDashboardHostPin(dashboardHostPin(), drifted)).toThrow(TemplateDriftError);
  });
});
