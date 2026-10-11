import type { A2UIView } from "@genui/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatPanel } from "./chat-panel.js";
import "./chat-panel.js";

const view: A2UIView = {
  catalogId: "genui.widgets.v1",
  nodes: [{ id: "root", component: "Text", text: "Answer: revenue is up" }],
};

afterEach(() => document.body.replaceChildren());

describe("chat-panel agent answer panels", () => {
  it("renders the agent's A2UI view through a DEFINED lu-a2ui-view, with content", async () => {
    const panel = document.createElement("chat-panel") as ChatPanel;
    panel.agentPanels = [{ id: "exec-1", view }];
    document.body.append(panel);
    await panel.updateComplete;
    const el = panel.shadowRoot?.querySelector(".agent-panel > lu-a2ui-view") as HTMLElement;
    expect(el).not.toBeNull();
    // Registered: an unknown tag would stay an HTMLElement with no shadow root.
    expect(customElements.get("lu-a2ui-view")).toBeDefined();
    await (el as unknown as { updateComplete: Promise<unknown> }).updateComplete;
    expect(el.shadowRoot?.textContent).toContain("Answer: revenue is up");
    // No legacy gx-* element anywhere in the panel (the static guard G-C bans defining one).
    const legacy = [...(panel.shadowRoot?.querySelectorAll("*") ?? [])].filter((e) =>
      e.localName.startsWith("gx-")
    );
    expect(legacy).toEqual([]);
  });
});
