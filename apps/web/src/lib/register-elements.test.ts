// The slim register (register-elements.ts) must define the element of EVERY kind genUI draws, and the
// elements those widgets mount inside them. Imports nothing else that defines elements, so a kind whose
// element is missing from register-elements.ts fails here instead of drawing blank in the embed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TAG_FOR_KIND } from "../studio/kind-tags.js";
import "./register-elements.js";

const INNER = ["lu-time-range-picker", "lu-a2ui-view", "lu-sandbox"];

describe("register-elements", () => {
  it("defines the element of every kind in TAG_FOR_KIND, plus the inner elements", () => {
    const tags = [
      ...Object.values(TAG_FOR_KIND).filter((t): t is string => t !== undefined),
      ...INNER,
    ];
    expect(tags.length).toBeGreaterThan(INNER.length);
    expect(tags.filter((t) => customElements.get(t) === undefined)).toEqual([]);
  });

  it("never pulls in the full register (it would put every lu-* element back in the embed)", () => {
    const src = readFileSync(path.resolve(__dirname, "register-elements.ts"), "utf8");
    expect(src).not.toMatch(/(?:import|from)\s*["'][^"']*renderer-lit\/register["']/);
  });
});
