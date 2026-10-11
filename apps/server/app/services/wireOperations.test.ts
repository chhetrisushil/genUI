import { describe, expect, it } from "vitest";
import { LEGACY_OPS_REFUSED, parseWireOperations } from "./wireOperations";

// `PATCH /layout` takes loom-ui `Operation`s only (6.3 D1b). The legacy `{ op: ... }` spelling is
// refused with a 422 - and in particular a legacy `configure` can no longer slip a prop past the
// display-key admission (`assertDisplayConfig`) that only an `Operation` `setProps` used to get.

const status = (fn: () => unknown): number | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as { status?: number }).status;
  }
  return undefined;
};

describe("parseWireOperations", () => {
  it("passes loom-ui operations through", () => {
    const ops = [
      { type: "setPlacement", nodeId: "a", row: 1, column: 1 },
      { type: "removeNode", nodeId: "b" },
    ];
    expect(parseWireOperations(ops)).toEqual(ops);
  });

  it("refuses every legacy layout op with a 422, whatever its kind", () => {
    for (const op of [
      { op: "move", componentId: "a", x: 0, y: 0 },
      { op: "resize", componentId: "a", x: 0, y: 0, w: 4, h: 2 },
      { op: "configure", componentId: "a", config: { hiddenColumns: ["x"] } },
      { op: "configure", componentId: "a", config: { anyOtherProp: 1 } },
      { op: "remove", componentId: "a" },
      { op: "explode", componentId: "a" },
    ])
      expect(
        status(() => parseWireOperations([op])),
        JSON.stringify(op)
      ).toBe(422);
  });

  it("refuses a legacy op mixed into a valid batch, so nothing partial is applied", () => {
    expect(
      status(() =>
        parseWireOperations([
          { type: "removeNode", nodeId: "b" },
          { op: "remove", componentId: "a" },
        ])
      )
    ).toBe(422);
  });

  it("the refusal names the way forward", () => {
    try {
      parseWireOperations([{ op: "move", componentId: "a", x: 0, y: 0 }]);
    } catch (e) {
      expect((e as Error).message).toBe(LEGACY_OPS_REFUSED);
    }
    expect(LEGACY_OPS_REFUSED).toMatch(/Operation/);
  });

  it("a body that is not an operation at all is the client's 400, never a throw", () => {
    for (const bad of [null, 7, "x", [], {}, { type: "nope" }, { type: "setProps" }])
      expect(
        status(() => parseWireOperations([bad])),
        JSON.stringify(bad)
      ).toBe(400);
  });
});
