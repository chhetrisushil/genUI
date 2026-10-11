// apps/server/app/authoring/units.test.ts
import { validateExperience } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import { catalogFor } from "../experience/catalog";
import { authoringCatalogFor } from "./catalog";
import { builtinSpec, container, scriptSpec, widget } from "./fixtures.test-support";
import { UNTITLED_OBJECTIVE, familyRootTitle, synthesizeIntent } from "./intent";
import {
  buildOrderKeyRemap,
  isValidOrderKey,
  layoutOrderKeys,
  operationOrderKeys,
} from "./orderKeys";
import { convertProvider, topoOrder, typesByHandle } from "./provider";
import { isReadableMessage, messageToText } from "./text";

describe("authoringCatalogFor", () => {
  it("is the dashboard catalogue with every binding optional", () => {
    const a = authoringCatalogFor("alice");
    const d = catalogFor("alice");
    expect(a.entries.map((e) => e.name)).toEqual(d.entries.map((e) => e.name));
    expect(a.entries.every((e) => e.binding === "optional")).toBe(true);
    expect(d.entries.some((e) => e.binding === "required")).toBe(true);
    expect(a.entries.map((e) => [e.props, e.textProps])).toEqual(
      d.entries.map((e) => [e.props, e.textProps])
    );
    expect(a.id).not.toBe(d.id);
  });

  it("makes an unbound data widget valid (the dashboard catalogue refuses it)", async () => {
    const { blueprintToExperience } = await import("./forward");
    const bp = (await import("./fixtures.test-support")).draft(
      container("root", "U", [widget("a", "G", { props: { title: "A" } })])
    );
    const exp = blueprintToExperience(bp, { intent: synthesizeIntent("t") }).experience;
    if (exp === undefined) throw new Error("no experience");
    const codes = (cat: ReturnType<typeof catalogFor>) =>
      validateExperience(exp, cat, "web").findings.map((f) => f.code);
    expect(codes(catalogFor(undefined))).toContain("missing-binding");
    expect(codes(authoringCatalogFor(undefined))).not.toContain("missing-binding");
  });
});

describe("order-key remap (plan 4.5)", () => {
  it("valid keys map to themselves; the count of invalid keys is reported", () => {
    const r = buildOrderKeyRemap(["G", "T", "a", "0"]);
    expect(r.map.size).toBe(0);
    expect(r.unrepresentable).toEqual([]);
    expect(isValidOrderKey("a-b")).toBe(false);
  });

  it("is injective and strictly order-preserving over snapshots AND ops", () => {
    const keys = ["G", "a-b", "a_c", "b", "!x", "~", "T", "U", "U-"];
    const r = buildOrderKeyRemap(keys);
    expect(r.unrepresentable).toEqual([]);
    const sorted = [...new Set(keys)].sort();
    const mapped = sorted.map((k) => r.map.get(k) ?? k);
    expect(new Set(mapped).size).toBe(mapped.length);
    for (let i = 1; i < mapped.length; i++)
      expect((mapped[i - 1] as string) < (mapped[i] as string)).toBe(true);
    for (const m of mapped) expect(isValidOrderKey(m)).toBe(true);
  });

  it("a key that must sort below '0' quarantines the family (an EMPTY remap, never a partial one)", () => {
    const r = buildOrderKeyRemap(["!", "0", "a-b"]);
    expect(r.unrepresentable).toEqual(["!"]);
    expect(r.map.size).toBe(0);
  });

  it("collects keys from a tree and from nested ops", () => {
    expect(
      [
        ...layoutOrderKeys(
          container("root", "U", [widget("a", "G"), container("c", "H", [widget("b", "I")])])
        ),
      ].sort()
    ).toEqual(["G", "H", "I", "U"]);
    const keys = operationOrderKeys({
      type: "prompt",
      text: "t",
      materialized: [
        { type: "insertNode", parentId: "root", node: widget("n", "Q") },
        { type: "moveNode", nodeId: "a", newParentId: "root", newOrder: "R" },
        {
          type: "prompt",
          text: "t",
          materialized: [{ type: "moveNode", nodeId: "a", newParentId: "root", newOrder: "S" }],
        },
      ],
    });
    expect([...keys].sort()).toEqual(["Q", "R", "S"]);
  });
});

describe("intent", () => {
  it("is the lineage title, or a fallback for an empty one; source is user", () => {
    expect(synthesizeIntent("Ops")).toEqual({ objective: "Ops", source: "user" });
    expect(synthesizeIntent("").objective).toBe(UNTITLED_OBJECTIVE);
    expect(synthesizeIntent(undefined).objective).toBe(UNTITLED_OBJECTIVE);
  });

  it("a fork or merge inherits the family ROOT's title (cycle- and dangling-safe)", () => {
    const lineages = new Map<string, { title: string; forkedFrom?: string | null }>([
      ["root", { title: "Original" }],
      ["fork", { title: "Fork of it", forkedFrom: "v_barrier" }],
      ["forkfork", { title: "Fork of fork", forkedFrom: "v_b2" }],
      ["loop1", { title: "L1", forkedFrom: "v_l2" }],
      ["loop2", { title: "L2", forkedFrom: "v_l1" }],
      ["dangling", { title: "D", forkedFrom: "v_nowhere" }],
    ]);
    const owner = new Map([
      ["v_barrier", "root"],
      ["v_b2", "fork"],
      ["v_l1", "loop1"],
      ["v_l2", "loop2"],
    ]);
    const lookup = {
      lineage: (id: string) => lineages.get(id),
      lineageOfVersion: (v: string) => owner.get(v),
    };
    expect(familyRootTitle("root", lookup)).toBe("Original");
    expect(familyRootTitle("fork", lookup)).toBe("Original");
    expect(familyRootTitle("forkfork", lookup)).toBe("Original");
    expect(familyRootTitle("dangling", lookup)).toBe("D");
    expect(["L1", "L2"]).toContain(familyRootTitle("loop1", lookup));
    expect(familyRootTitle("missing", lookup)).toBeUndefined();
  });
});

describe("provider conversion", () => {
  it("topoOrder is the old interpreter's: deps first, cycles and missing deps tolerated", () => {
    const mk = (stepId: string, dependsOn: string[]) => ({
      stepId,
      toolName: "t",
      toolVersion: "1",
      toolSchemaHash: "h",
      arguments: {},
      dependsOn,
      idempotent: true,
    });
    expect(topoOrder([mk("b", ["a"]), mk("a", [])]).map((s) => s.stepId)).toEqual(["a", "b"]);
    expect(
      topoOrder([mk("a", ["b"]), mk("b", ["a"])])
        .map((s) => s.stepId)
        .sort()
    ).toEqual(["a", "b"]);
    expect(topoOrder([mk("a", ["ghost"])]).map((s) => s.stepId)).toEqual(["a"]);
  });

  it("an unbound built-in uses the old default type and does not error; a script keeps its source", () => {
    const orphan = convertProvider("H", builtinSpec("H", "sales.summary"), []);
    expect(orphan.findings).toEqual([]);
    expect(orphan.spec?.reshaping).toEqual({
      engine: "Named",
      scriptRef: "sales.summary|metric_card",
    });
    const script = convertProvider("H", scriptSpec("H", "x.y", "1+1"), ["data_table"]);
    expect(script.script?.source).toBe("1+1");
    expect(script.spec?.reshaping.scriptRef).toBe(script.script?.address);
  });

  it("a key that differs from spec.opaqueHandle is an error, and the key wins", () => {
    const r = convertProvider("KEY", builtinSpec("OTHER", "sales.summary"), []);
    expect(r.findings.map((f) => f.code)).toContain("provider-handle-mismatch");
    expect(r.spec?.handle).toBe("KEY");
  });

  it("typesByHandle lists distinct types in walk order", () => {
    const t = typesByHandle(
      container("root", "U", [
        widget("a", "G", { binding: { opaqueHandle: "H", priority: "P1" } }),
        widget("b", "H", { binding: { opaqueHandle: "H", priority: "P1" } }),
        widget("c", "I", {
          component: { name: "data_table", version: "1.0.0" },
          binding: { opaqueHandle: "H", priority: "P1" },
        }),
      ])
    );
    expect(t.get("H")).toEqual(["metric_card", "data_table"]);
  });
});

describe("messages", () => {
  it("bare string -> key = text; localized -> key + fallback; params refused unless accepted", () => {
    expect(messageToText("Hi", false)).toEqual({ ok: true, text: { key: "Hi", fallback: "Hi" } });
    expect(messageToText({ kind: "localized", key: "k", defaultMessage: "Kay" }, false)).toEqual({
      ok: true,
      text: { key: "k", fallback: "Kay" },
    });
    const withParams = {
      kind: "localized",
      key: "k",
      defaultMessage: "K {n}",
      params: { n: { value: 1 } },
    };
    expect(messageToText(withParams, false)).toMatchObject({
      ok: false,
      code: "message-params-unsupported",
    });
    expect(messageToText(withParams, true)).toMatchObject({
      ok: true,
      droppedParams: { n: { value: 1 } },
    });
    expect(
      messageToText({ kind: "localized", key: "k", defaultMessage: "K", params: {} }, false)
    ).toMatchObject({ ok: false });
  });

  it("empty strings, empty keys and non-messages are unreadable", () => {
    for (const v of [
      "",
      3,
      null,
      undefined,
      {},
      { kind: "localized", key: "", defaultMessage: "x" },
    ])
      expect(isReadableMessage(v)).toBe(false);
  });
});
