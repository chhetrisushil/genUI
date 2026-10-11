import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Experience, type ExperienceNode, type Operation, client } from "../api.js";
import { CLIENT_OPS } from "../model.js";
import type { OpPanel } from "./op-panel.js";
import "./op-panel.js";

type Container = Extract<ExperienceNode, { kind: "container" }>;
const widget = (id: string, over: Record<string, unknown> = {}): ExperienceNode =>
  ({
    id,
    order: "a",
    kind: "semantic",
    span: 6,
    type: "metric_card",
    typeVersion: "1.0.0",
    label: { key: "Revenue", fallback: "Revenue" },
    props: {},
    ...over,
  }) as ExperienceNode;
const root: Container = {
  id: "root",
  order: "a",
  kind: "container",
  direction: "grid",
  span: 12,
  children: [
    widget("w1"),
    {
      id: "box",
      order: "b",
      kind: "container",
      direction: "row",
      span: 12,
      children: [],
    },
  ],
};
const head = {
  experienceId: "bp_1",
  versionHash: "sha256:x",
  root,
  providers: { OPQ_a: {}, OPQ_b: {} },
} as unknown as Experience;

let ops: Operation[];
let refused: Operation[];
let bound: { nodeId: string; toolName: string }[];

const mount = async (selectedId: string, h: Experience = head) => {
  const panel = document.createElement("op-panel") as OpPanel;
  panel.head = h;
  panel.selectedId = selectedId;
  panel.addEventListener("apply-op", (e) => ops.push((e as CustomEvent<Operation>).detail));
  panel.addEventListener("op-refused", (e) => refused.push((e as CustomEvent<Operation>).detail));
  panel.addEventListener("bind-tool", (e) =>
    bound.push((e as CustomEvent<{ nodeId: string; toolName: string }>).detail)
  );
  document.body.append(panel);
  await panel.updateComplete;
  return { panel, root: panel.shadowRoot as ShadowRoot };
};
const click = (root: ShadowRoot, label: RegExp | string): void => {
  const b = [...root.querySelectorAll("button")].find((x) =>
    typeof label === "string" ? x.textContent?.trim() === label : label.test(x.textContent ?? "")
  );
  if (!b) throw new Error(`no button ${label}`);
  b.click();
};
const choose = (select: HTMLSelectElement, value: string): void => {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
};
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  ops = [];
  refused = [];
  bound = [];
  vi.spyOn(client, "compatibleTools").mockResolvedValue({
    tools: [
      { name: "sales.summary", description: "Summary", builtin: true },
      { name: "inventory.levels", description: "Levels", builtin: false },
    ],
  });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("op-panel emits loom-ui Operations", () => {
  it("a title edit on a widget is setLabel (not a setProps patch)", async () => {
    const { root } = await mount("w1");
    const input = root.querySelector('input[aria-label="title"]') as HTMLInputElement;
    expect(input.value).toBe("Revenue");
    input.value = "Net revenue";
    input.dispatchEvent(new Event("change"));
    expect(ops).toEqual([
      { type: "setLabel", nodeId: "w1", label: { key: "Net revenue", fallback: "Net revenue" } },
    ]);
  });

  it("a title edit on a container is setTitle; clearing it sends null", async () => {
    const { root } = await mount("box");
    const input = root.querySelector('input[aria-label="title"]') as HTMLInputElement;
    input.value = "Region";
    input.dispatchEvent(new Event("change"));
    input.value = "";
    input.dispatchEvent(new Event("change"));
    expect(ops).toEqual([
      { type: "setTitle", nodeId: "box", title: { key: "Region", fallback: "Region" } },
      { type: "setTitle", nodeId: "box", title: null },
    ]);
  });

  it("inserting a widget under a container is ONE insertNode with a labelled, unbound semantic node", async () => {
    const { root } = await mount("root");
    const title = root.querySelector(
      'input[placeholder="widget title (optional)"]'
    ) as HTMLInputElement;
    title.value = "Orders";
    title.dispatchEvent(new Event("input"));
    await tick();
    click(root, "+ data_table");
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      type: "insertNode",
      parentId: "root",
      node: {
        kind: "semantic",
        type: "data_table",
        typeVersion: "1.0.0",
        span: 6,
        label: { key: "Orders", fallback: "Orders" },
        props: {},
      },
    });
    const node = (ops[0] as Extract<Operation, { type: "insertNode" }>).node;
    expect(node.id).toMatch(/^n_[0-9a-f]{8}$/);
    expect(node.order).toMatch(/^[0-9A-Za-z]+$/);
    expect(node.order > "b").toBe(true);
    click(root, "+ column");
    expect(ops[1]).toMatchObject({
      type: "insertNode",
      parentId: "root",
      node: { kind: "container", direction: "column", span: 12, children: [] },
    });
  });

  it("a widget offers no insert controls; a span change is setPlacement, clamped", async () => {
    const { root } = await mount("w1");
    expect([...root.querySelectorAll("button")].some((b) => /^\+ /.test(b.textContent ?? ""))).toBe(
      false
    );
    const span = root.querySelector('input[type="number"]') as HTMLInputElement;
    span.value = "40";
    span.dispatchEvent(new Event("change"));
    expect(ops).toEqual([{ type: "setPlacement", nodeId: "w1", span: 12 }]);
  });

  it("move and remove: moveNode under a chosen container, removeNode; the root offers neither", async () => {
    const { root } = await mount("w1");
    const parent = root.querySelector('select[aria-label="choose parent…"]') as HTMLSelectElement;
    expect([...parent.options].map((o) => o.value)).toEqual(["", "root", "box"]);
    choose(parent, "box");
    click(root, "remove node");
    expect(ops).toMatchObject([
      { type: "moveNode", nodeId: "w1", newParentId: "box" },
      { type: "removeNode", nodeId: "w1" },
    ]);
    document.body.replaceChildren();
    const r = await mount("root");
    expect(r.root.querySelector('select[aria-label="choose parent…"]')).toBeNull();
    expect(
      [...r.root.querySelectorAll("button")].some((b) => b.textContent === "remove node")
    ).toBe(false);
  });

  it("binding: a live tool goes to the server flow (bind-tool, no op); an existing provider is bindProvider; unbind is unbindProvider", async () => {
    const { panel, root } = await mount("w1");
    await tick();
    await panel.updateComplete;
    const tools = root.querySelector(
      'select[aria-label="bind to a live tool…"]'
    ) as HTMLSelectElement;
    expect([...tools.options].map((o) => o.value)).toEqual([
      "",
      "sales.summary",
      "inventory.levels",
    ]);
    choose(tools, "sales.summary");
    expect(bound).toEqual([{ nodeId: "w1", toolName: "sales.summary" }]);
    expect(ops).toEqual([]);
    const providers = root.querySelector(
      'select[aria-label="bind to a provider…"]'
    ) as HTMLSelectElement;
    expect([...providers.options].map((o) => o.value)).toEqual(["", "OPQ_a", "OPQ_b"]);
    choose(providers, "OPQ_b");
    expect(ops).toEqual([{ type: "bindProvider", nodeId: "w1", handle: "OPQ_b", priority: "P1" }]);

    document.body.replaceChildren();
    const bound2 = {
      ...head,
      root: {
        ...root0(),
        children: [widget("w1", { binding: { handle: "OPQ_a", priority: "P1" } })],
      },
    } as unknown as Experience;
    const b = await mount("w1", bound2);
    expect(b.root.textContent).toContain("bound to OPQ_a");
    click(b.root, "unbind");
    expect(ops[1]).toEqual({ type: "unbindProvider", nodeId: "w1" });
  });

  it("NEVER sends a prompt, and nothing outside the client allowlist: every control, every op", async () => {
    // Drive every control the panel renders for each kind of node and collect what it emits.
    const nodes = ["root", "box", "w1"];
    for (const id of nodes) {
      document.body.replaceChildren();
      const { panel, root } = await mount(id);
      await tick();
      await panel.updateComplete;
      for (const b of root.querySelectorAll("button")) b.click();
      for (const i of root.querySelectorAll<HTMLInputElement>("input")) {
        i.value = i.type === "number" ? "3" : "x";
        i.dispatchEvent(new Event("input"));
        i.dispatchEvent(new Event("change"));
      }
      for (const s of root.querySelectorAll<HTMLSelectElement>("select")) {
        const o = [...s.options].find((x) => x.value !== "");
        if (o) choose(s, o.value);
      }
    }
    expect(ops.length).toBeGreaterThan(5);
    expect(refused).toEqual([]); // no control even TRIED a disallowed op
    const types = new Set(ops.map((o) => o.type));
    expect(types.has("prompt" as never)).toBe(false);
    for (const t of types) expect(CLIENT_OPS as readonly string[]).toContain(t);
  });
});

it("the single door drops a prompt (and any op off the allowlist) and says so", async () => {
  const { panel } = await mount("w1");
  const emit = (panel as unknown as { emit(op: Operation): void }).emit.bind(panel);
  emit({ type: "prompt", text: "forge", materialized: [] });
  emit({ type: "setRole", nodeId: "w1", role: "tabs" });
  emit({ type: "removeNode", nodeId: "w1" });
  expect(ops).toEqual([{ type: "removeNode", nodeId: "w1" }]);
  expect(refused.map((o) => o.type)).toEqual(["prompt", "setRole"]);
});

function root0(): Container {
  return { ...root, children: [] };
}
