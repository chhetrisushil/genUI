// apps/server/app/authoring/units.test.ts
import { describe, expect, it } from "vitest";
import { catalogFor } from "../experience/catalog";
import { authoringCatalogFor } from "./catalog";
import { UNTITLED_OBJECTIVE, familyRootTitle, synthesizeIntent } from "./intent";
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
