import { afterEach, describe, expect, it } from "vitest";
import type {
  Experience,
  ExperienceNode,
  Operation,
  OperationRecord,
  VersionSummary,
} from "../api.js";
import type { HistoryPanel } from "./history-panel.js";
import { summarize } from "./history-panel.js";
import type { LocalizationPanel } from "./localization-panel.js";
import type { TreeView } from "./tree-view.js";
import type { VersionGraph } from "./version-graph.js";
import "./history-panel.js";
import "./localization-panel.js";
import "./tree-view.js";
import "./version-graph.js";

afterEach(() => document.body.replaceChildren());

type Container = Extract<ExperienceNode, { kind: "container" }>;
const sem = (id: string, label?: string, handle?: string): ExperienceNode =>
  ({
    id,
    order: id,
    kind: "semantic",
    span: 6,
    type: "metric_card",
    typeVersion: "1.0.0",
    ...(label !== undefined && { label: { key: label, fallback: label } }),
    props: {},
    ...(handle !== undefined && { binding: { handle, priority: "P1" } }),
  }) as ExperienceNode;
const root: Container = {
  id: "root",
  order: "a",
  kind: "container",
  direction: "grid",
  span: 12,
  children: [
    sem("w1", "Revenue", "OPQ_1"),
    sem("w2"),
    {
      id: "c1",
      order: "z",
      kind: "container",
      direction: "row",
      span: 12,
      title: { key: "Region", fallback: "Region" },
      children: [sem("w3", "Orders")],
    },
  ],
};
const mount = async <T extends HTMLElement & { updateComplete: Promise<boolean> }>(
  tag: string,
  props: Record<string, unknown>
): Promise<{ el: T; root: ShadowRoot }> => {
  const el = document.createElement(tag) as T;
  Object.assign(el, props);
  document.body.append(el);
  await el.updateComplete;
  return { el, root: el.shadowRoot as ShadowRoot };
};

describe("tree-view", () => {
  it("draws the Experience tree: titles, bound handles, unbound tags, container headings; a click selects", async () => {
    const { el, root: shadow } = await mount<TreeView>("tree-view", { root, selected: "w1" });
    const text = shadow.textContent ?? "";
    expect(text).toContain("Revenue");
    expect(text).toContain("OPQ_1");
    expect(text).toContain("unbound");
    expect(text).toContain("row · Region");
    expect(text).toContain("metric_card"); // a widget with no label is called by its type
    expect(shadow.querySelectorAll(".node")).toHaveLength(5);
    expect(shadow.querySelector(".node.selected")?.textContent).toContain("w1");
    let picked = "";
    el.addEventListener("select-node", (e) => (picked = (e as CustomEvent<string>).detail));
    (shadow.querySelectorAll(".node")[2] as HTMLElement).click();
    expect(picked).toBe("w2");
  });
});

describe("history-panel", () => {
  const ops: Operation[] = [
    { type: "insertNode", parentId: "root", node: sem("w9") },
    { type: "removeNode", nodeId: "w9" },
    { type: "moveNode", nodeId: "w1", newParentId: "c1", newOrder: "b" },
    { type: "setProps", nodeId: "w1", patch: { unit: "usd", format: "x" } },
    { type: "setLabel", nodeId: "w1", label: { key: "R", fallback: "R" } },
    { type: "setLabel", nodeId: "w1", label: null },
    { type: "setTitle", nodeId: "c1", title: { key: "T", fallback: "T" } },
    { type: "setPlacement", nodeId: "w1", span: 3 },
    { type: "bindProvider", nodeId: "w1", handle: "OPQ_1" },
    { type: "unbindProvider", nodeId: "w1" },
    { type: "remapProvider", handle: "OPQ_1", spec: {} as never },
    { type: "removeProvider", handle: "OPQ_1" },
    { type: "prompt", text: "add a table", materialized: [] },
    { type: "setRole", nodeId: "c1", role: "tabs" },
  ];

  it("summarises every operation of the union (a log may hold ops this app never sends)", () => {
    const lines = ops.map(summarize);
    expect(lines).toEqual([
      "insert semantic w9 under root",
      "remove w9",
      "move w1 → c1",
      "setProps w1 {unit, format}",
      "title w1 → R",
      "title w1 → —",
      "heading c1 → T",
      "place w1",
      "bind w1 ← OPQ_1",
      "unbind w1",
      "remap OPQ_1",
      "remove provider OPQ_1",
      'prompt "add a table" (0 ops)',
      "setRole c1",
    ]);
  });

  it("lists the log, marks the scrub position, and reports a replay that reproduced the stored version", async () => {
    const records: OperationRecord[] = ops.slice(0, 2).map((op, seq) => ({
      id: `o${seq}`,
      blueprintId: "bp_1",
      seq,
      baseVersion: "a",
      resultVersion: "b",
      op,
      author: "alice",
      createdAt: "2026-10-11T00:00:00Z",
    }));
    const { el, root: shadow } = await mount<HistoryPanel>("history-panel", {
      operations: records,
      previewSeq: 1,
      scrub: {
        atSeq: 1,
        reconstructed: {} as Experience,
        matchesStored: true,
        storedVersion: "sha256:abc",
      },
    });
    expect(shadow.querySelectorAll(".op")).toHaveLength(3); // live head + two ops
    expect(shadow.querySelector(".op.at")?.textContent).toContain("remove w9");
    expect(shadow.querySelector(".banner.ok")?.textContent).toContain(
      "reproduced the stored version"
    );
    let upto: number | undefined = -1;
    el.addEventListener("scrub", (e) => (upto = (e as CustomEvent<number | undefined>).detail));
    (
      [...shadow.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("here")
      ) as HTMLElement
    ).click();
    expect(upto).toBe(0);
  });
});

describe("version-graph", () => {
  const v = (hash: string, parents: string[]): VersionSummary => ({
    versionHash: hash,
    lineageId: "bp_1",
    parents,
    sourceKind: "prompt",
    author: "alice",
    createdAt: "2026-10-11T00:00:00Z",
  });
  it("shows genesis / linear / merge versions and emits fork, rebase and merge-pick per version", async () => {
    const versions = [
      v("sha256:aaaaaaaaaaaa1111", []),
      v("sha256:bbbbbbbbbbbb2222", ["sha256:aaaaaaaaaaaa1111"]),
    ];
    const { el, root: shadow } = await mount<VersionGraph>("version-graph", {
      versions,
      head: "sha256:bbbbbbbbbbbb2222",
      mergePicks: [],
    });
    expect(shadow.querySelectorAll(".row")).toHaveLength(2);
    expect(shadow.querySelector(".row.head")?.textContent).toContain("HEAD");
    expect(shadow.textContent).toContain("genesis");
    const acts: { action: string; hash: string }[] = [];
    el.addEventListener("version-action", (e) => acts.push((e as CustomEvent).detail));
    for (const b of shadow.querySelectorAll(".row")[0]?.querySelectorAll("button") ?? []) b.click();
    expect(acts.map((a) => a.action)).toEqual(["inspect", "fork", "rebase", "merge-pick"]);
  });
});

describe("localization-panel", () => {
  it("classifies the Experience's own strings against the active catalogue", async () => {
    const exp = { root } as unknown as Experience;
    const { root: shadow } = await mount<LocalizationPanel>("localization-panel", {
      experience: exp,
    });
    const text = shadow.textContent ?? "";
    expect(text).toMatch(/\d+%/);
    expect(text).toContain("Revenue");
  });

  it("says so when a blueprint has no text yet", async () => {
    const empty = { root: { ...root, children: [sem("w2")] } } as unknown as Experience;
    const { root: shadow } = await mount<LocalizationPanel>("localization-panel", {
      experience: empty,
    });
    expect(shadow.textContent).toContain("No text in this blueprint yet");
  });
});
