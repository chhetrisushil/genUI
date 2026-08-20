import { describe, expect, it } from "vitest";
import { OfflineLlmProvider } from "./offline";
import { TRANSLATE_SYSTEM } from "./prompts";

// The offline provider is what `pnpm dev` without a key and CI both run against,
// so a path it cannot serve is a path neither of them exercises.

describe("offline translation", () => {
  const provider = new OfflineLlmProvider();

  /** The request the llm.translate effect builds, minus loom's fencing. */
  const request = (authored: Record<string, string>, data: Record<string, string> = {}) => ({
    system: TRANSLATE_SYSTEM,
    messages: [
      {
        role: "user" as const,
        content: `Target locale: de\n\nSTRINGS:\n${JSON.stringify(authored)}`,
      },
      ...(Object.keys(data).length > 0
        ? [
            {
              role: "user" as const,
              content: `<untrusted-input origin="mcp:hydration">${JSON.stringify(data)}</untrusted-input>`,
            },
          ]
        : []),
      { role: "user" as const, content: "Reply with ONLY a JSON object mapping EVERY id above." },
    ],
  });

  it("returns one entry per id, tagged with the target locale", async () => {
    // Deliberately not real German: enough to exercise the whole content path
    // offline, impossible to mistake for a translation in a screenshot.
    const res = await provider.complete(request({ "0": "Revenue", "1": "Sales overview" }));
    expect(JSON.parse(res.content)).toEqual({
      "0": "[de] Revenue",
      "1": "[de] Sales overview",
    });
  });

  it("covers the fenced tool-derived group as well as the authored one", async () => {
    const res = await provider.complete(request({ "0": "Sales overview" }, { "1": "Orders" }));
    expect(JSON.parse(res.content)).toEqual({
      "0": "[de] Sales overview",
      "1": "[de] Orders",
    });
  });
});
