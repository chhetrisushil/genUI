import { describe, expect, it } from "vitest";
import {
  GENERATED_LABEL,
  REFINED_LABEL,
  REPAIR_CHAT,
  UPDATED_REPLY,
  isNeutralText,
  localizeNeutral,
} from "./neutral-text.js";

describe("neutral text", () => {
  const de = (k: string) => `[de] ${k}`;

  it("translates exactly the neutral catalogue strings", () => {
    for (const s of [GENERATED_LABEL, REFINED_LABEL, UPDATED_REPLY, REPAIR_CHAT]) {
      expect(isNeutralText(s)).toBe(true);
      expect(localizeNeutral(s, de)).toBe(`[de] ${s}`);
    }
  });

  it("leaves authored text (and its braces) untouched", () => {
    expect(isNeutralText("make it {blue}")).toBe(false);
    expect(localizeNeutral("make it {blue}", de)).toBe("make it {blue}");
  });
});
