import { ApiError } from "@genui/client";
import { type Blueprint, blueprint$, cell, grid } from "@loomwork/blueprint-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { client } from "../state.js";
import type { ExperimentPage } from "./experiment-page.js";
import type { SharedPage } from "./shared-page.js";
import "./experiment-page.js";
import "./shared-page.js";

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
const wireFields = (legacy = false) =>
  legacy
    ? { blueprint: undefined, inventory: undefined, dashboard: undefined }
    : {
        blueprint: bp,
        inventory: {
          experienceId: "d",
          versionHash: "v1",
          handles: [{ handle: "h-k", priority: "P0", params: [], revision: "r" }],
        },
        dashboard: { title: "Dash", filters: { dashboard: [], byComponent: { k: [ownFilter] } } },
      };
const layout = { blueprintId: "d", title: "Dash", components: [] };

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", FakeIO);
  vi.spyOn(client, "hydrate").mockResolvedValue({ batchId: "b", results: [] });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const frameIn = async (host: HTMLElement) => {
  const canvas = await vi.waitFor(() => {
    const c = host.shadowRoot?.querySelector("dashboard-canvas");
    expect(c).not.toBeNull();
    return c as HTMLElement;
  });
  const frame = await vi.waitFor(() => {
    const f = canvas.shadowRoot?.querySelector('[data-widget-id="k"] > widget-frame');
    expect(f).not.toBeNull();
    return f as HTMLElement & { updateComplete: Promise<unknown> };
  });
  await frame.updateComplete;
  return frame;
};
const notice = async (host: HTMLElement) => {
  const n = await vi.waitFor(() => {
    const el = host.shadowRoot?.querySelector("legacy-notice");
    expect(el).not.toBeNull();
    return el as HTMLElement & { updateComplete: Promise<unknown> };
  });
  await n.updateComplete;
  return n;
};
const FILTER_PIN = 'button[title="Filter this widget"]';

describe("shared-page", () => {
  const share = (over: Record<string, unknown> = {}) =>
    vi.spyOn(client, "getShared").mockResolvedValue({
      dashboardId: "d",
      mode: "live",
      access: "view",
      sharedBy: "alice",
      sharedAt: "2026-10-01T00:00:00Z",
      layout,
      ...wireFields(),
      ...over,
    } as never);
  const mount = (): SharedPage => {
    const el = document.createElement("shared-page") as SharedPage;
    el.token = "tok";
    document.body.append(el);
    return el;
  };

  it("a LIVE share gets the widget's own filter from the wire alone", async () => {
    share();
    const frame = await frameIn(mount());
    expect(frame.shadowRoot?.querySelector(FILTER_PIN)).not.toBeNull();
  });

  it("a SNAPSHOT share has no live tool behind it, so no widget filter", async () => {
    share({ mode: "snapshot", data: { "h-k": { type: "metric", value: 1 } } });
    const frame = await frameIn(mount());
    expect(frame.shadowRoot?.querySelector(FILTER_PIN)).toBeNull();
    expect(client.hydrate).not.toHaveBeenCalled();
  });

  it("a legacy row shows the not-converted notice, not a blank canvas", async () => {
    share({ ...wireFields(true) });
    const el = mount();
    const n = await notice(el);
    expect(n.shadowRoot?.textContent).toContain("is not available");
    expect(n.shadowRoot?.textContent).not.toContain("ask the agent");
    expect(el.shadowRoot?.querySelector("dashboard-canvas")).toBeNull();
  });

  it("a 410 archived share shows the notice, not 'doesn't exist'", async () => {
    vi.spyOn(client, "getShared").mockRejectedValue(new ApiError("archived", 410, true));
    const el = mount();
    const n = await notice(el);
    expect(n.shadowRoot?.textContent).toContain("is not available");
    expect(el.shadowRoot?.textContent).not.toContain("doesn't exist");
    expect(el.shadowRoot?.querySelector("dashboard-canvas")).toBeNull();
  });

  it("a 410 WITHOUT the archived flag is still a missing share", async () => {
    vi.spyOn(client, "getShared").mockRejectedValue(new ApiError("gone", 410));
    const el = mount();
    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain("doesn't exist"));
    expect(el.shadowRoot?.querySelector("legacy-notice")).toBeNull();
  });

  it("a missing share says so", async () => {
    vi.spyOn(client, "getShared").mockRejectedValue(new Error("404"));
    const el = mount();
    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain("doesn't exist"));
  });
});

describe("experiment-page", () => {
  const serve = (over: Record<string, unknown> = {}) =>
    vi.spyOn(client, "serveVariant").mockResolvedValue({
      dashboardId: "d",
      checkpointId: "c1",
      variant: "A",
      goal: "convert",
      layout,
      ...wireFields(),
      ...over,
    } as never);
  const mount = (): ExperimentPage => {
    const el = document.createElement("experiment-page") as ExperimentPage;
    el.experimentId = "e1";
    document.body.append(el);
    return el;
  };

  it("gets the widget's own filter from the wire alone", async () => {
    serve();
    const frame = await frameIn(mount());
    expect(frame.shadowRoot?.querySelector(FILTER_PIN)).not.toBeNull();
  });

  it("a 410 archived variant shows the notice, and no error toast", async () => {
    vi.spyOn(client, "serveVariant").mockRejectedValue(new ApiError("archived", 410, true));
    const el = mount();
    const n = await notice(el);
    expect(n.shadowRoot?.textContent).toContain("is not available");
    expect(el.shadowRoot?.querySelector("dashboard-canvas")).toBeNull();
  });

  it("a legacy variant shows the not-converted notice", async () => {
    serve({ ...wireFields(true) });
    const n = await notice(mount());
    expect(n.shadowRoot?.textContent).toContain("is not available");
    expect(n.shadowRoot?.textContent).not.toContain("ask the agent");
  });
});
