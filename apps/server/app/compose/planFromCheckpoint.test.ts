import type { PublicLayoutSchema } from "@genui/shared";
import { describe, expect, it } from "vitest";
import { planFromCheckpoint } from "./publicLayout";

// Since the provider-privacy rulings a generate/refine checkpoint stores the NEUTRAL label and
// keeps the prompt/instruction editor-only (`editorLabel`). The refine model's context is the
// real words, never "Refined dashboard".
describe("planFromCheckpoint", () => {
  const layout = { blueprintId: "d", title: "t", components: [] } as unknown as PublicLayoutSchema;
  it("summarises with the editor-only prompt when the checkpoint has one", () => {
    expect(
      planFromCheckpoint({
        label: "Refined dashboard",
        editorLabel: "only ACME",
        layout,
        manifest: { nodes: [] },
      }).summary
    ).toBe("only ACME");
  });
  it("falls back to the label on a pre-ruling row", () => {
    expect(
      planFromCheckpoint({ label: "only ACME", layout, manifest: { nodes: [] } }).summary
    ).toBe("only ACME");
  });
});
