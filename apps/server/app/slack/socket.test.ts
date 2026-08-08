import { describe, expect, it } from "vitest";
import { planEnvelope } from "./socket";

// Slack's two unforgiving rules, isolated from the WebSocket so they can be
// asserted rather than hoped for.

describe("planEnvelope", () => {
  it("acks an event envelope — an unacked one is redelivered, and a redelivered generation is a second dashboard", () => {
    const plan = planEnvelope({
      type: "events_api",
      envelope_id: "e1",
      payload: { event: { type: "app_mention", text: "hi" } },
    });
    expect(plan.ack).toBe(true);
    expect(plan.event).toEqual({ type: "app_mention", text: "hi" });
  });

  it("treats disconnect as reconnect, not as failure", () => {
    // Slack recycles a connection roughly hourly and warns first; both arrive here.
    expect(planEnvelope({ type: "disconnect" })).toMatchObject({ reconnect: true, ack: false });
  });

  it("says nothing back to hello", () => {
    expect(planEnvelope({ type: "hello" })).toEqual({ ack: false, reconnect: false });
  });

  it("acks an envelope type it does not handle, so Slack stops resending it", () => {
    const plan = planEnvelope({ type: "slash_commands", envelope_id: "e2" });
    expect(plan).toMatchObject({ ack: true, reconnect: false });
    expect(plan.event).toBeUndefined();
  });

  it("never acks what carries no envelope id", () => {
    expect(planEnvelope({ type: "events_api", payload: {} }).ack).toBe(false);
  });
});
