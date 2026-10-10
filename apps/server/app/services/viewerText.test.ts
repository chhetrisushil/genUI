import type { ChatMessage, NotificationInfo } from "@genui/shared";
import { describe, expect, it } from "vitest";
import {
  GENERATED_LABEL,
  PRD_CHAT,
  REFINED_LABEL,
  REMAP_LABEL,
  REPAIR_CHAT,
  REPAIR_LABEL,
  UPDATED_REPLY,
  chatFor,
  chatVariants,
  checkpointLabel,
  notificationsFor,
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

  it("a remap or repair row is neutral for everyone, whatever its stored text (decided by kind)", () => {
    for (const canEdit of [true, false]) {
      for (const label of [
        'Repointed "Revenue" to sales.revenue_timeseries',
        "Pointed Revenue at sales.summary", // any pre-ruling wording
      ])
        expect(checkpointLabel({ kind: "remap", label }, canEdit)).toBe(REMAP_LABEL);
      // A visual edit is the UI's own wording, even one that happens to look like a remap.
      expect(checkpointLabel({ kind: "visual", label: 'Repointed "x" to y' }, canEdit)).toBe(
        'Repointed "x" to y'
      );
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
  const msg = (m: Partial<ChatMessage> & { editorText?: string; analyst?: true }) =>
    ({ id: "m", author: "user", text: "", ...m }) as ChatMessage & {
      editorText?: string;
      analyst?: true;
    };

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
      UPDATED_REPLY, // the model's reply to an authoring turn can quote the hidden prompt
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

  it("an authoring turn's reply is the editor's; an analyst answer (after its gate) is the viewer's own", () => {
    const log = [
      msg({ id: "1", text: REFINED_LABEL, editorText: "only ACME please" }),
      msg({
        id: "2",
        author: "agent",
        text: UPDATED_REPLY,
        editorText: "Filtered to ACME as requested",
      }),
      // A pre-ruling reply, interleaved with a repair note before it landed.
      msg({ id: "3", text: "show only ACME" }),
      msg({ id: "4", author: "system", kind: "drift_repaired", text: "🔧 …" }),
      msg({ id: "5", author: "agent", text: "Filtered to ACME as requested" }),
      // The analyst: a gate, then the answer to the viewer's own question.
      msg({ id: "6", author: "system", kind: "clarification", text: "A couple of details…" }),
      msg({ id: "7", author: "agent", text: "Revenue dipped in EMEA." }),
      msg({ id: "8", author: "system", text: "Analysis cancelled." }),
    ];
    const viewer = chatFor(log, false, new Set()).map((m) => m.text);
    expect(viewer[1]).toBe(UPDATED_REPLY);
    expect(viewer[4]).toBe(UPDATED_REPLY);
    expect(viewer[6]).toBe("Revenue dipped in EMEA.");
    expect(JSON.stringify(viewer)).not.toContain("ACME");
    const editor = chatFor(log, true, new Set()).map((m) => m.text);
    expect(editor[1]).toBe("Filtered to ACME as requested");
    expect(editor[4]).toBe("Filtered to ACME as requested");
  });

  it("the first message of a truncated log, an agent line with nothing before it, is redacted", () => {
    const viewer = chatFor([msg({ author: "agent", text: "Filtered to ACME" })], false, new Set());
    expect(viewer[0].text).toBe(UPDATED_REPLY);
  });

  it("a marked analyst answer is the viewer's even with an authoring turn and a repair between it and its gate", () => {
    const log = [
      msg({ id: "1", author: "system", kind: "clarification", text: "A couple of details…" }),
      msg({ id: "2", text: REFINED_LABEL, editorText: "only ACME please" }),
      msg({ id: "3", author: "system", kind: "drift_repaired", text: REPAIR_CHAT }),
      msg({ id: "4", author: "agent", text: "Revenue dipped in EMEA.", analyst: true }),
    ];
    const viewer = chatFor(log, false, new Set());
    expect(viewer[3].text).toBe("Revenue dipped in EMEA.");
    for (const m of viewer) expect(m).not.toHaveProperty("analyst");
    // Unmarked, the same line would be read by shape — and redacted (its gate is not last).
    const unmarked = chatFor(
      log.map((m) => (m.id === "4" ? { ...m, analyst: undefined } : m)),
      false,
      new Set()
    );
    expect(unmarked[3].text).toBe(UPDATED_REPLY);
  });

  it("neutral lines are read in the reader's language; authored lines are not keys", () => {
    const de = (k: string) => `[de] ${k}`;
    const log = [
      msg({ id: "1", text: GENERATED_LABEL, editorText: "q3 deck" }),
      msg({ id: "2", author: "agent", text: UPDATED_REPLY, editorText: "Done {as asked}" }),
    ];
    expect(chatFor(log, false, new Set(), de).map((m) => m.text)).toEqual([
      `[de] ${GENERATED_LABEL}`,
      `[de] ${UPDATED_REPLY}`,
    ]);
    expect(chatFor(log, true, new Set(), de).map((m) => m.text)).toEqual([
      "q3 deck",
      "Done {as asked}",
    ]);
  });

  it("the PRD marker (no prompt text in it) stays as written for a viewer", () => {
    expect(chatFor([msg({ text: PRD_CHAT })], false, new Set())[0].text).toBe(PRD_CHAT);
  });
});

describe("notificationsFor", () => {
  const n = (
    type: NotificationInfo["type"],
    payload: Record<string, unknown>
  ): NotificationInfo => ({
    id: `ntf_${type}`,
    type,
    payload,
    createdAt: "2026-01-01T00:00:00.000Z",
    read: false,
  });
  const feed = [
    n("tool_removed", { tool: "sales.summary" }),
    n("tool_changed", { tool: "sales.top_products" }),
    n("drift_repaired", { dashboardId: "d1", checkpointId: "c1", tools: ["sales.summary"] }),
    n("comment_added", { dashboardId: "d1", componentId: null, by: "Bob", tool: "sales.summary" }),
    n("no_such_kind" as NotificationInfo["type"], { tool: "sales.summary" }),
  ];

  it("a viewer gets no tool name, and only the kinds known to be viewer-safe (fail closed)", () => {
    const out = notificationsFor(feed, true);
    expect(JSON.stringify(out)).not.toContain("sales.");
    expect(out.map((x) => x.type)).toEqual(["drift_repaired", "comment_added"]);
    expect(out[0].payload).toEqual({ dashboardId: "d1", checkpointId: "c1" });
  });

  it("an editor still reads the catalogue notices; only the legacy repair tools are dropped", () => {
    const out = notificationsFor(feed, false);
    expect(out.map((x) => x.type)).toHaveLength(5);
    expect(out[0].payload).toEqual({ tool: "sales.summary" });
    expect(out[2].payload).toEqual({ dashboardId: "d1", checkpointId: "c1" });
  });
});
