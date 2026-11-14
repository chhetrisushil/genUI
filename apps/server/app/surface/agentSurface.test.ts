import type { AgentSurfaceState } from "@genui/shared";
import { SURFACE_PATCH } from "@loomwork/agent-surface";
import type { EventEnvelope } from "@loomwork/core";
import { describe, expect, it } from "vitest";
import { type A2UIPatch, foldSurface } from "./a2ui";
import { agentPatchesFor, agentSurfaceId, answerToView } from "./agentSurface";

// A minimal SURFACE_PATCH envelope; only the fields the bridge reads matter.
const surfaceEvent = (surface: string, patches: A2UIPatch[]): EventEnvelope =>
  ({
    eventType: SURFACE_PATCH,
    executionId: "ask-dash_1-x",
    payload: { surface, patches },
  }) as unknown as EventEnvelope;

const panelPatch = (executionId: string, answer: string): A2UIPatch => ({
  op: "merge",
  path: "panels",
  value: { [executionId]: answerToView(answer) },
});

describe("answerToView", () => {
  it("builds a valid single-root A2UI view carrying the answer as a literal", () => {
    const view = answerToView("Revenue is up 12%.");
    expect(view.nodes.filter((n) => n.id === "root")).toHaveLength(1);
    const answer = view.nodes.find((n) => n.component === "Text");
    expect(answer?.text).toBe("Revenue is up 12%.");
  });
});

describe("agentPatchesFor (bridge routing)", () => {
  it("routes an agent-surface patch to its dashboard", () => {
    const patches = [panelPatch("ask-dash_1-x", "hi")];
    const routed = agentPatchesFor(surfaceEvent(agentSurfaceId("dash_1"), patches));
    expect(routed).toEqual({ dashboardId: "dash_1", patches });
  });

  it("ignores a non-agent surface (e.g. the chat surface)", () => {
    expect(agentPatchesFor(surfaceEvent("chat", [panelPatch("x", "hi")]))).toBeUndefined();
  });

  it("ignores non-SURFACE_PATCH events", () => {
    const e = { eventType: "AGENT_COMPLETED", payload: {} } as unknown as EventEnvelope;
    expect(agentPatchesFor(e)).toBeUndefined();
  });

  it("ignores an empty or malformed patch batch", () => {
    expect(agentPatchesFor(surfaceEvent(agentSurfaceId("dash_1"), []))).toBeUndefined();
    const bad = {
      eventType: SURFACE_PATCH,
      payload: { surface: agentSurfaceId("d") },
    } as unknown as EventEnvelope;
    expect(agentPatchesFor(bad)).toBeUndefined();
  });

  it("preserves a dashboard id that itself contains the delimiter", () => {
    // agentSurfaceId only prefixes, so a hyphen/colon-bearing id round-trips intact.
    const id = "dash_1-fork_2";
    const routed = agentPatchesFor(surfaceEvent(agentSurfaceId(id), [panelPatch("x", "hi")]));
    expect(routed?.dashboardId).toBe(id);
  });
});

describe("fold (idempotency + accumulation)", () => {
  it("keys panels by executionId so an at-least-once retry overwrites, not duplicates", () => {
    // Same execution emitted twice (a retried agent turn) → exactly one panel.
    const once = foldSurface([panelPatch("exec-1", "first")]) as AgentSurfaceState;
    const twice = foldSurface([
      panelPatch("exec-1", "first"),
      panelPatch("exec-1", "corrected"),
    ]) as AgentSurfaceState;
    expect(Object.keys(once.panels ?? {})).toEqual(["exec-1"]);
    expect(Object.keys(twice.panels ?? {})).toEqual(["exec-1"]);
    const text = twice.panels?.["exec-1"]?.nodes.find((n) => n.component === "Text")?.text;
    expect(text).toBe("corrected"); // last write wins
  });

  it("accumulates one panel per distinct analysis", () => {
    const state = foldSurface([
      panelPatch("exec-1", "a"),
      panelPatch("exec-2", "b"),
    ]) as AgentSurfaceState;
    expect(Object.keys(state.panels ?? {}).sort()).toEqual(["exec-1", "exec-2"]);
  });
});
