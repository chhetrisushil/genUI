import type { ChatMessage } from "@genui/shared";
import { describe, expect, it } from "vitest";
import {
  GENERATED_LABEL,
  PRD_CHAT,
  REFINED_LABEL,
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

  it("a refine is the instruction for an editor and 'Refined dashboard' for a viewer, stored or legacy", () => {
    const stored = { kind: "prompt" as const, label: REFINED_LABEL, editorLabel: "make it blue" };
    expect(checkpointLabel(stored, true)).toBe("make it blue");
    expect(checkpointLabel(stored, false)).toBe(REFINED_LABEL);
    const legacy = { kind: "prompt" as const, label: "make it blue" };
    expect(checkpointLabel(legacy, true)).toBe("make it blue");
    expect(checkpointLabel(legacy, false)).toBe(REFINED_LABEL);
  });

  it("leaves every other label as written", () => {
    expect(checkpointLabel({ kind: "visual", label: "Layout edited" }, false)).toBe(
      "Layout edited"
    );
    expect(checkpointLabel({ kind: "restore", label: "Restored v2" }, false)).toBe("Restored v2");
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
      REFINED_LABEL, // a legacy refine instruction is the owner's words too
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

  it("the PRD marker (no prompt text in it) stays as written for a viewer", () => {
    expect(chatFor([msg({ text: PRD_CHAT })], false, new Set())[0].text).toBe(PRD_CHAT);
  });
});
