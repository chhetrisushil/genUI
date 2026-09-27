import type { ChatMessage } from "@genui/shared";
import { describe, expect, it } from "vitest";
import {
  GENERATED_LABEL,
  REMAP_LABEL,
  REPAIR_CHAT,
  REPAIR_LABEL,
  chatFor,
  chatVariants,
  checkpointLabel,
} from "./viewerText";

// User ruling (provider privacy): labels, chat and live events carry NO tool names for anyone,
// and the generate prompt only for the owner and editors — a viewer sees "Generated dashboard".
// Rows written before the ruling are redacted on the way out.

describe("checkpointLabel", () => {
  it("serves the editor-only detail to an editor, the neutral label to a viewer", () => {
    const c = { kind: "generate" as const, label: GENERATED_LABEL, editorLabel: "q3 revenue deck" };
    expect(checkpointLabel(c, true)).toBe("q3 revenue deck");
    expect(checkpointLabel(c, false)).toBe(GENERATED_LABEL);
  });

  it("a legacy generate row (label = the prompt, no detail) is the prompt only for an editor", () => {
    const c = { kind: "generate" as const, label: "q3 revenue deck" };
    expect(checkpointLabel(c, true)).toBe("q3 revenue deck");
    expect(checkpointLabel(c, false)).toBe(GENERATED_LABEL);
  });

  it("a legacy label naming a tool is neutral for everyone", () => {
    for (const canEdit of [true, false]) {
      expect(
        checkpointLabel(
          { kind: "visual", label: 'Repointed "Revenue" to sales.revenue_timeseries' },
          canEdit
        )
      ).toBe(REMAP_LABEL);
      expect(
        checkpointLabel(
          { kind: "repair", label: "Auto-repaired data mapping (sales.summary, inventory.levels)" },
          canEdit
        )
      ).toBe(REPAIR_LABEL);
    }
  });

  it("leaves every other label as written", () => {
    expect(checkpointLabel({ kind: "visual", label: "Layout edited" }, false)).toBe(
      "Layout edited"
    );
    expect(checkpointLabel({ kind: "prompt", label: "make it blue" }, false)).toBe("make it blue");
  });
});

describe("chat", () => {
  const msg = (m: Partial<ChatMessage> & { editorText?: string }) =>
    ({ id: "m", author: "user", text: "", ...m }) as ChatMessage & { editorText?: string };

  it("chatVariants: the editor sees the detail, the viewer the neutral text, neither the field", () => {
    const { editor, viewer } = chatVariants(
      msg({ text: GENERATED_LABEL, editorText: "q3 revenue deck" })
    );
    expect(editor).toEqual({ id: "m", author: "user", text: "q3 revenue deck" });
    expect(viewer).toEqual({ id: "m", author: "user", text: GENERATED_LABEL });
  });

  it("chatFor redacts a legacy generate prompt for a viewer only, and a legacy repair note for everyone", () => {
    const log = [
      msg({ id: "1", text: "q3 revenue deck" }),
      msg({ id: "2", author: "agent", text: "Dashboard generated." }),
      msg({ id: "3", text: "make it blue" }),
      msg({
        id: "4",
        author: "system",
        kind: "drift_repaired",
        text: "🔧 A backend data source changed shape — I repaired the mapping automatically (sales.summary).",
      }),
    ];
    const prompts = new Set(["q3 revenue deck"]);
    const viewer = chatFor(log, false, prompts);
    expect(viewer.map((m) => m.text)).toEqual([
      GENERATED_LABEL,
      "Dashboard generated.",
      "make it blue",
      REPAIR_CHAT,
    ]);
    const editor = chatFor(log, true, prompts);
    expect(editor.map((m) => m.text)).toEqual([
      "q3 revenue deck",
      "Dashboard generated.",
      "make it blue",
      REPAIR_CHAT,
    ]);
    for (const m of [...viewer, ...editor]) expect(m).not.toHaveProperty("editorText");
  });
});
