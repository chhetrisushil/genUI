import { describe, expect, it } from "vitest";
import { synthesizeIntent } from "../../../authoring/intent";
import { builtinSpec, container, draft, scriptSpec, widget } from "./fixtures.test-support";
// apps/server/app/store/migrations/legacy/roundtrip.test.ts
import { type LegacyBlueprint, legacyStableStringify } from "./model";
import { diffPlanes, proveIdentity } from "./roundtrip";

// The comparator must FIRE: every plane the proof claims to compare has a negative case here.
const intent = synthesizeIntent("Fixture blueprint");
const ctx = { intent };

const bound = (extra: Partial<LegacyBlueprint> = {}): LegacyBlueprint =>
  draft(
    container("root", "U", [
      widget("a", "G", {
        props: { title: "a" },
        binding: { opaqueHandle: "OPQ_a", priority: "P1" },
      }),
    ]),
    { providers: { OPQ_a: builtinSpec("OPQ_a", "sales.summary") }, ...extra }
  );

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function backOf(bp: LegacyBlueprint): LegacyBlueprint {
  const p = proveIdentity(bp, ctx);
  expect(p.ok).toBe(true);
  return clone(p.back as LegacyBlueprint);
}

describe("proveIdentity fires on a real difference", () => {
  const withParams = (params: unknown) =>
    draft(
      container("root", "U", [
        widget("a", "G", {
          props: {
            title: { kind: "localized", key: "greet", defaultMessage: "Hi {n}", params },
          },
        }),
      ])
    );

  it("acceptParamLoss with params: ok=false, the layout differs, the loss is listed", () => {
    const p = proveIdentity(withParams({ n: { value: 3 } }), { ...ctx, acceptParamLoss: true });
    expect(p.ok).toBe(false);
    expect(p.differences).toContain("layout");
    expect(p.forward.droppedParams.length).toBe(1);
  });

  it("acceptParamLoss with params:{}: ok=false, the layout differs", () => {
    const p = proveIdentity(withParams({}), { ...ctx, acceptParamLoss: true });
    expect(p.ok).toBe(false);
    expect(p.differences).toContain("layout");
  });

  it("without acceptParamLoss the params are refused (an error finding)", () => {
    const p = proveIdentity(withParams({ n: { value: 3 } }), ctx);
    expect(p.ok).toBe(false);
  });

  const mutations: [string, (b: LegacyBlueprint) => void, string][] = [
    [
      "provider arguments",
      (b) => ((b.providers.OPQ_a?.executionGraph[0] as { arguments: object }).arguments = { x: 1 }),
      "providers",
    ],
    [
      "dependsOn",
      (b) => ((b.providers.OPQ_a?.executionGraph[0] as { dependsOn: string[] }).dependsOn = ["zz"]),
      "providers",
    ],
    [
      "cachePolicy",
      (b) =>
        ((b.providers.OPQ_a as { cachePolicy: object }).cachePolicy = {
          ttlSeconds: 1,
          scope: "global",
        }),
      "providers",
    ],
    [
      "outputShapeHash",
      (b) => ((b.providers.OPQ_a as { outputShapeHash: string }).outputShapeHash = "h"),
      "providers",
    ],
    [
      "widget span",
      (b) => ((b.layout as { children: { span: number }[] }).children[0]!.span = 3),
      "layout",
    ],
    ["container gap", (b) => ((b.layout as { gap?: number }).gap = 9), "layout"],
    [
      "binding priority",
      (b) =>
        ((b.layout as { children: { binding: { priority: string } }[] })
          .children[0]!.binding.priority = "P3"),
      "layout",
    ],
  ];
  for (const [name, mutate, plane] of mutations)
    it(`a changed ${name} in R(F(B)) is reported as ${plane}`, () => {
      const bp = bound();
      const back = backOf(bp);
      mutate(back);
      expect(diffPlanes(bp, back)).toEqual([plane]);
    });

  it("a script whose bytes differ from the stored one is a providers difference", () => {
    const bp = draft(
      container("root", "U", [
        widget("a", "G", { binding: { opaqueHandle: "OPQ_s", priority: "P1" } }),
      ]),
      {
        providers: {
          OPQ_s: scriptSpec("OPQ_s", "sales.summary", "(() => ({ type: 'metric', value: 0 }))()"),
        },
      }
    );
    expect(proveIdentity(bp, ctx).ok).toBe(true);
    const p = proveIdentity(bp, ctx, () => "(() => ({ type: 'metric', value: 1 }))()");
    expect(p.ok).toBe(false);
    expect(p.differences).toContain("providers");
  });

  it("a script the store cannot read fails closed", () => {
    const bp = draft(
      container("root", "U", [
        widget("a", "G", { binding: { opaqueHandle: "OPQ_s", priority: "P1" } }),
      ]),
      { providers: { OPQ_s: scriptSpec("OPQ_s", "sales.summary", "(() => 1)()") } }
    );
    expect(proveIdentity(bp, ctx, () => undefined).ok).toBe(false);
  });
});

describe("tied sibling order keys (render order is (order, id))", () => {
  const tied = (ids: string[]) =>
    draft(
      container(
        "root",
        "U",
        ids.map((id) => widget(id, "M", { props: { title: id } }))
      )
    );

  it("tied keys stored in id order prove clean", () => {
    const p = proveIdentity(tied(["a", "b", "c"]), ctx);
    expect(p.ok).toBe(true);
    expect(p.differences).toEqual([]);
  });

  it("tied keys stored out of id order are refused with tied-order-reorders", () => {
    const p = proveIdentity(tied(["c", "a", "b"]), ctx);
    expect(p.ok).toBe(false);
    expect(p.findings.map((f) => f.code)).toContain("tied-order-reorders");
  });

  it("untied siblings stored out of key order are refused with sibling-order-reorders", () => {
    const bp = draft(container("root", "U", [widget("a", "N"), widget("b", "M")]));
    const p = proveIdentity(bp, ctx);
    expect(p.ok).toBe(false);
    expect(p.findings.map((f) => f.code)).toContain("sibling-order-reorders");
  });

  it("the comparator itself reports a tie that reorders as a layout difference", () => {
    const bp = tied(["a", "b", "c"]);
    const back = backOf(bp);
    (back.layout as { children: unknown[] }).children.reverse();
    // reversed array, same keys: render order (order, id) is unchanged, so still equal
    expect(diffPlanes(bp, back)).toEqual([]);
    // a swapped KEY changes the render order and must be reported
    const swapped = backOf(bp);
    const kids = (swapped.layout as { children: { order: string }[] }).children;
    (kids[0] as { order: string }).order = "N";
    expect(diffPlanes(bp, swapped)).toEqual(["layout"]);
    expect(legacyStableStringify(bp)).not.toBe(legacyStableStringify(swapped));
  });

  it("tied keys that are NOT siblings are unaffected", () => {
    const bp = draft(
      container("root", "U", [
        container("g2", "M", [widget("z", "M"), widget("y", "N")]),
        container("g1", "N", [widget("b", "M")]),
      ])
    );
    expect(proveIdentity(bp, ctx).ok).toBe(true);
  });
});
