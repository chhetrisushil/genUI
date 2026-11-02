import { describe, expect, it } from "vitest";
import { GATE_SIGNAL } from "../human/effects";
import { isRunWorkflowRun, ownsRun } from "./runOwnership";

// The wizard / ask routes resume an executionId taken from the request body. They must resume only
// a run the CALLER started, of the kind the route serves: never another user's run, and never an
// `approval-<id>` promotion gate.

const run = (context: Record<string, unknown>) => ({
  status: "suspended",
  suspendedOn: { on: GATE_SIGNAL, correlationKey: "g" },
  variables: { _input: { spec: { steps: [] }, context } },
});
const wizard = run({ userId: "alice" });
const ask = run({ userId: "alice", dashboardId: "d1" });
// The promotion gate: no spec, the shape approval-gate runs have.
const approval = {
  status: "suspended",
  suspendedOn: { on: GATE_SIGNAL, correlationKey: "approval", viewDigest: "v2:d" },
  variables: { _input: { blueprintId: "bp", versionHash: "v", approvers: ["bob"] } },
};

describe("ownsRun", () => {
  it("the owner may answer their own wizard and ask runs", () => {
    expect(ownsRun(wizard, "wiz-1", "alice", { wizard: true })).toBe(true);
    expect(ownsRun(ask, "ask-d1-x1", "alice", { ask: "d1" })).toBe(true);
  });

  it("someone else's run is refused", () => {
    expect(ownsRun(wizard, "wiz-1", "mallory", { wizard: true })).toBe(false);
    expect(ownsRun(ask, "ask-d1-x1", "mallory", { ask: "d1" })).toBe(false);
  });

  it("the kind must match the route, and an ask must be on its own dashboard", () => {
    expect(ownsRun(wizard, "wiz-1", "alice", { ask: "d1" })).toBe(false);
    expect(ownsRun(ask, "ask-d1-x1", "alice", { wizard: true })).toBe(false);
    expect(ownsRun(ask, "ask-d1-x1", "alice", { ask: "d2" })).toBe(false);
    // right prefix and owner, but the durable context names another dashboard
    expect(
      ownsRun(run({ userId: "alice", dashboardId: "d9" }), "ask-d1-x1", "alice", { ask: "d1" })
    ).toBe(false);
  });

  it("an approval gate is never ours, whoever asks and whatever id it is addressed by", () => {
    expect(isRunWorkflowRun(approval)).toBe(false);
    expect(ownsRun(approval, "approval-appr_1", "bob", { wizard: true })).toBe(false);
    expect(ownsRun(approval, "wiz-1", "bob", { wizard: true })).toBe(false);
    expect(ownsRun(approval, "ask-d1-x", "bob", { ask: "d1" })).toBe(false);
  });

  it("an unknown run is refused the same way", () => {
    expect(ownsRun(null, "wiz-1", "alice", { wizard: true })).toBe(false);
    expect(ownsRun(undefined, "wiz-1", "alice", { wizard: true })).toBe(false);
  });
});
