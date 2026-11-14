import { i18n } from "@genui/i18n/browser";
import { type Blueprint, blueprint$, cell, grid } from "@loomwork/blueprint-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Experience, GraphView, PreviewPayload } from "../api.js";
import type { AuthoringApp } from "./authoring-app.js";
import "./authoring-app.js";

// The shell against a scripted server: open a blueprint, preview it (samples + hydrate), edit a
// title (one setLabel op, guarded by the head it was read at) and switch language (a refetch of
// the canvas payload landed with handle.update).

const HYD = "loom-ui.hydration";
const H1 = `sha256:${"1".repeat(64)}`;
const H2 = `sha256:${"2".repeat(64)}`;

const widget = (id: string, label: string, binding?: { handle: string; priority: "P1" }) => ({
  id,
  order: id === "w1" ? "a" : "b",
  kind: "semantic" as const,
  span: 6,
  type: "metric_card",
  typeVersion: "1.0.0",
  label: { key: label, fallback: label },
  props: {},
  ...(binding !== undefined && { binding }),
});
const experience = (hash: string, labelA: string): Experience =>
  ({
    experienceId: "bp_1",
    versionHash: hash,
    intent: { objective: "Revenue board", source: "user" },
    meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "prompt" },
    parents: [],
    providers: {},
    vocabularyFloor: { types: [] },
    root: {
      id: "root",
      order: "a",
      kind: "container",
      direction: "grid",
      span: 12,
      children: [
        widget("w1", labelA),
        widget("w2", "Orders", { handle: "OPQ_live", priority: "P1" }),
      ],
    },
  }) as unknown as Experience;

const kpi = (id: string, handle: string, title: string) =>
  ({
    _tag: "Widget",
    id,
    kind: "Kpi",
    title,
    props: {},
    binding: { projectionId: HYD, path: `values.${handle}`, status: { path: `status.${handle}` } },
  }) as never;
const blueprint = (labelA: string): Blueprint =>
  blueprint$({
    id: "bp_1@1",
    title: "Revenue board",
    projections: [HYD],
    layout: grid({
      columns: 12,
      children: [
        cell(6, kpi("w1", "preview_w1", labelA), { row: 1, column: 1 }),
        cell(6, kpi("w2", "OPQ_live", "Orders"), { row: 1, column: 7 }),
      ],
    }),
  });

interface Seen {
  method: string;
  url: string;
  body?: unknown;
  lang?: string;
}
let seen: Seen[];
let head: Experience;
let labelA: string;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

const graph = (): GraphView => ({
  lineage: {
    id: "bp_1",
    title: "Revenue board",
    ownerId: "alice",
    genesisVersion: H1,
    headVersion: head.versionHash,
    sourceKind: "prompt",
    createdAt: "2026-10-11T00:00:00Z",
    updatedAt: "2026-10-11T00:00:00Z",
  },
  versions: [],
  operations: [],
  head,
  nodeCount: 3,
  headForeign: false,
});

beforeEach(() => {
  seen = [];
  labelA = "Revenue";
  head = experience(H1, labelA);
  sessionStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (
        url: string,
        init?: { method?: string; body?: string; headers?: Record<string, string> }
      ) => {
        const method = init?.method ?? "GET";
        seen.push({
          method,
          url,
          ...(init?.body !== undefined && { body: JSON.parse(init.body) }),
          ...(init?.headers?.["accept-language"] !== undefined && {
            lang: init.headers["accept-language"],
          }),
        });
        const path = url.split("?")[0] as string;
        if (path === "/api/users")
          return json({
            users: [
              { id: "alice", name: "Alice" },
              { id: "bob", name: "Bob" },
            ],
          });
        if (path === "/api/auth/login")
          return json({ token: "t", user: { id: "alice", name: "Alice" } });
        if (path === "/api/authoring/blueprints") return json({ blueprints: [graph().lineage] });
        if (path === "/api/authoring/blueprints/bp_1") return json(graph());
        if (path === "/api/authoring/blueprints/bp_1/preview") {
          const preview: PreviewPayload = {
            versionHash: head.versionHash,
            title: "Revenue board",
            blueprint: blueprint(labelA),
            inventory: { handles: [{ handle: "OPQ_live", priority: "P1" }] },
            samples: { preview_w1: { type: "metric", value: 11, label: "Revenue" } as never },
          };
          return json(preview);
        }
        if (path === "/api/authoring/blueprints/bp_1/hydrate")
          return json({
            data: { OPQ_live: { type: "metric", value: 99, label: "Orders" } },
            errors: {},
          });
        if (path === "/api/authoring/blueprints/bp_1/op") {
          head = experience(H2, JSON.parse(init?.body ?? "{}").op.label?.fallback ?? labelA);
          labelA =
            (head.root as { children: { label: { fallback: string } }[] }).children[0]?.label
              .fallback ?? labelA;
          return json({ ok: true, versionHash: H2, head });
        }
        if (path === "/api/authoring/blueprints/bp_1/governance")
          return json({ approvals: [], promotions: [], headForeign: false });
        if (path === "/api/authoring/tools") return json({ tools: [] });
        return json({ error: `unscripted ${method} ${url}` }, 404);
      }
    )
  );
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  i18n.activate("en", {});
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const open = async (): Promise<{ app: AuthoringApp; root: ShadowRoot }> => {
  const app = document.createElement("authoring-app") as AuthoringApp;
  document.body.append(app);
  const root = app.shadowRoot as ShadowRoot;
  await vi.waitFor(() =>
    expect(
      [...root.querySelectorAll("button")].some((b) => /Sign in as Alice/.test(b.textContent ?? ""))
    ).toBe(true)
  );
  [...root.querySelectorAll("button")]
    .find((b) => /Sign in as Alice/.test(b.textContent ?? ""))
    ?.click();
  await vi.waitFor(() => expect(root.querySelector(".bp")).not.toBeNull());
  (root.querySelector(".bp") as HTMLElement).click();
  await vi.waitFor(() => expect(root.querySelector("tree-view")).not.toBeNull());
  return { app, root };
};
const showPreview = async (root: ShadowRoot): Promise<HTMLElement> => {
  const seg = [...root.querySelectorAll(".seg")].find(
    (s) => s.textContent?.trim() === "Preview"
  ) as HTMLElement;
  seg.click();
  await vi.waitFor(() => {
    const canvas = root.querySelector("preview-canvas");
    expect(canvas?.shadowRoot?.querySelectorAll("[data-widget-id]")).toHaveLength(2);
  });
  return (root.querySelector("preview-canvas")?.shadowRoot as ShadowRoot).querySelector(
    ".mount"
  ) as HTMLElement;
};

describe("authoring-app", () => {
  it("previews the head through GET …/preview and hydrates the bound provider: samples first, live values over them", async () => {
    const { root } = await open();
    const mount = await showPreview(root);
    const previewCall = seen.find((s) =>
      s.url.startsWith("/api/authoring/blueprints/bp_1/preview")
    );
    expect(previewCall?.url).toBe(
      `/api/authoring/blueprints/bp_1/preview?locale=en&version=${encodeURIComponent(H1)}`
    );
    expect(seen.find((s) => s.url.endsWith("/hydrate"))?.body).toEqual({ versionHash: H1 });
    expect(mount.querySelector('[data-widget-id="w1"] lu-kpi')).not.toBeNull();
    expect(mount.querySelector('[data-widget-id="w2"] lu-kpi')).not.toBeNull();
    const canvas = root.querySelector("preview-canvas") as unknown as {
      data: { values: Record<string, unknown> };
    };
    await vi.waitFor(() =>
      expect(Object.keys(canvas.data.values).sort()).toEqual(["OPQ_live", "preview_w1"])
    );
  });

  it("a title edit sends ONE setLabel op guarded by the head it was read at, then reloads", async () => {
    const { root } = await open();
    const tree = root.querySelector("tree-view") as HTMLElement;
    tree.dispatchEvent(
      new CustomEvent("select-node", { detail: "w1", bubbles: true, composed: true })
    );
    const panel = root.querySelector("op-panel") as HTMLElement & { selectedId: string };
    await vi.waitFor(() => expect(panel.selectedId).toBe("w1"));
    await (panel as unknown as { updateComplete: Promise<boolean> }).updateComplete;
    await vi.waitFor(() =>
      expect(
        (panel.shadowRoot?.querySelector('input[aria-label="title"]') as HTMLInputElement | null)
          ?.value
      ).toBe("Revenue")
    );
    const input = panel.shadowRoot?.querySelector('input[aria-label="title"]') as HTMLInputElement;
    input.value = "Net revenue";
    input.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(seen.some((s) => s.url.endsWith("/op"))).toBe(true));
    const op = seen.find((s) => s.url.endsWith("/op"));
    expect(op?.body).toEqual({
      op: {
        type: "setLabel",
        nodeId: "w1",
        label: { key: "Net revenue", fallback: "Net revenue" },
      },
      expectedHead: H1,
    });
    // never a prompt, never a setProps title patch
    expect(JSON.stringify(op?.body)).not.toContain('"prompt"');
    await vi.waitFor(() =>
      expect(root.querySelector("tree-view")?.shadowRoot?.textContent).toContain("Net revenue")
    );
  });

  it("a locale switch refetches the canvas payload in the new language and lands it with handle.update (same elements)", async () => {
    const { root } = await open();
    const mount = await showPreview(root);
    const host = mount.querySelector('[data-widget-id="w1"]');
    expect(host).not.toBeNull();
    const before = seen.filter((s) => s.url.includes("/preview")).length;

    labelA = "Umsatz";
    head = experience(H1, "Revenue"); // the stored version is untouched; only the compile differs
    vi.spyOn(console, "info").mockImplementation(() => {}); // "[i18n] no de translation for …"
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    i18n.activate("de", {});
    await vi.waitFor(() =>
      expect(seen.filter((s) => s.url.includes("/preview")).length).toBe(before + 1)
    );
    const again = seen.filter((s) => s.url.includes("/preview")).at(-1);
    expect(again?.url).toContain("locale=de");
    expect(again?.lang).toBe("de");
    await tick();
    await vi.waitFor(() => {
      const canvas = root.querySelector("preview-canvas") as HTMLElement & { blueprint: Blueprint };
      expect(JSON.stringify(canvas.blueprint)).toContain("Umsatz");
    });
    await (root.querySelector("preview-canvas") as unknown as { updateComplete: Promise<boolean> })
      .updateComplete;
    const mountAfter = (
      root.querySelector("preview-canvas")?.shadowRoot as ShadowRoot
    ).querySelector(".mount") as HTMLElement;
    expect(mountAfter.querySelector('[data-widget-id="w1"]')).toBe(host);
  });

  it("a redacted view (the head is another principal's) shows a notice, draws nothing and sends no op", async () => {
    const redacted = { ...graph(), head: undefined, headForeign: true, nodeCount: 0 };
    const base = globalThis.fetch as unknown as (...a: unknown[]) => Promise<Response>;
    vi.stubGlobal("fetch", async (url: string, init?: unknown) =>
      url === "/api/authoring/blueprints/bp_1" ? json(redacted) : base(url, init)
    );
    const app = document.createElement("authoring-app") as AuthoringApp;
    document.body.append(app);
    const root = app.shadowRoot as ShadowRoot;
    await vi.waitFor(() => expect(root.querySelector("button.primary")).not.toBeNull());
    (root.querySelector("button.primary") as HTMLElement).click();
    await vi.waitFor(() => expect(root.querySelector(".bp")).not.toBeNull());
    (root.querySelector(".bp") as HTMLElement).click();
    await vi.waitFor(() => expect(root.textContent).toContain("content is not shown here"));
    expect(root.querySelector("tree-view")).toBeNull();
    expect(root.querySelector("op-panel")).toBeNull();
    expect(seen.some((s) => s.url.includes("/preview") || s.url.endsWith("/op"))).toBe(false);
  });
});

describe("authoring-app — password mode", () => {
  const PASSWORD = "hunter2-secret";
  let loginBodies: unknown[];
  beforeEach(() => {
    loginBodies = [];
    seen = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        seen.push({ method: init?.method ?? "GET", url });
        const path = url.split("?")[0] as string;
        if (path === "/api/auth/mode") return json({ authMode: "password" });
        if (path === "/api/users") return json({ error: "not authenticated" }, 401);
        if (path === "/api/auth/login") {
          const body = JSON.parse(init?.body ?? "{}") as { userId: string; password?: string };
          loginBodies.push(body);
          return body.userId === "alice" && body.password === PASSWORD
            ? json({ token: "t", user: { id: "alice", name: "Alice" } })
            : json({ error: "invalid credentials" }, 401);
        }
        if (path === "/api/authoring/blueprints") return json({ blueprints: [] });
        if (path === "/api/authoring/tools") return json({ tools: [] });
        return json({ error: `unscripted ${url}` }, 404);
      })
    );
  });

  const submit = async (root: ShadowRoot, user: string, pw: string): Promise<HTMLInputElement> => {
    await vi.waitFor(() => expect(root.querySelector('input[type="password"]')).not.toBeNull());
    (root.querySelector('input[name="username"]') as HTMLInputElement).value = user;
    const pwInput = root.querySelector('input[name="password"]') as HTMLInputElement;
    pwInput.value = pw;
    (root.querySelector("form") as HTMLFormElement).requestSubmit();
    return pwInput;
  };

  it("shows a password form, never the picker, and never lists users", async () => {
    const app = document.createElement("authoring-app") as AuthoringApp;
    document.body.append(app);
    const root = app.shadowRoot as ShadowRoot;
    await vi.waitFor(() => expect(root.querySelector('input[type="password"]')).not.toBeNull());
    expect(root.textContent).not.toMatch(/Sign in as/);
    expect(seen.some((s) => s.url === "/api/users")).toBe(false);
  });

  it("a mode-probe failure shows an error with Retry (never the picker), and Retry recovers", async () => {
    let up = false;
    const base = globalThis.fetch as unknown as (u: string, i?: unknown) => Promise<Response>;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: unknown) =>
        url.split("?")[0] === "/api/auth/mode" && !up
          ? json({ error: "bad gateway" }, 502)
          : base(url, init)
      )
    );
    const app = document.createElement("authoring-app") as AuthoringApp;
    document.body.append(app);
    const root = app.shadowRoot as ShadowRoot;
    await vi.waitFor(() => expect(root.textContent).toContain("Could not reach the server"));
    expect(root.textContent).not.toMatch(/No users found|Sign in as/);
    up = true;
    const retry = [...root.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Retry")
    );
    (retry as HTMLElement).click();
    await vi.waitFor(() => expect(root.querySelector('input[type="password"]')).not.toBeNull());
  });

  it("a wrong password shows one generic message and clears the field", async () => {
    const app = document.createElement("authoring-app") as AuthoringApp;
    document.body.append(app);
    const root = app.shadowRoot as ShadowRoot;
    const pwInput = await submit(root, "alice", "wrong");
    await vi.waitFor(() => expect(root.textContent).toContain("Invalid user or password."));
    expect(pwInput.value).toBe("");
    expect(root.textContent).not.toContain("invalid credentials");
    expect(sessionStorage.length).toBe(0);
  });

  it("the right password signs in, sends it only in the login body, and stores nothing", async () => {
    const app = document.createElement("authoring-app") as AuthoringApp;
    document.body.append(app);
    const root = app.shadowRoot as ShadowRoot;
    const pwInput = await submit(root, "alice", PASSWORD);
    await vi.waitFor(() => expect(root.textContent).toContain("Alice"));
    expect(loginBodies).toEqual([{ userId: "alice", password: PASSWORD }]);
    expect(pwInput.value).toBe("");
    expect(seen.some((s) => s.url.includes(PASSWORD))).toBe(false);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(PASSWORD);
    expect(JSON.stringify({ ...localStorage })).not.toContain(PASSWORD);
  });
});
