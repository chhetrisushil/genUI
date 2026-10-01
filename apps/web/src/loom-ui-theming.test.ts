import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import "./genui-page.js";
import "./studio/dashboard-canvas.js";

// genUI themes loom-ui through its public --lu-* tokens only. These pin the mapping on BOTH
// surfaces (the SPA's index.html and the embed's shadow styles) and the chart aspect override.

const cssText = (tag: string): string => {
  const ctor = customElements.get(tag) as unknown as { styles: unknown } | undefined;
  const s = ([] as unknown[]).concat(ctor?.styles ?? []);
  return s.map((r) => (r as { cssText: string }).cssText).join("\n");
};
const indexHtml = fs.readFileSync(path.resolve(__dirname, "../index.html"), "utf8");

describe("loom-ui dim-text token follows genUI's theme", () => {
  const re = /--lu-text-dim:\s*var\(--gx-text-dim\)\s*;/;
  it("is mapped in index.html", () => {
    expect(indexHtml).toMatch(re);
    expect(indexHtml).toMatch(/--gx-text-dim:\s*#/);
  });
  it("is mapped in the embed's shadow styles", () => {
    expect(cssText("genui-page")).toMatch(re);
    expect(cssText("genui-page")).toMatch(/--gx-text-dim:\s*#/);
  });
  it("is a plain var() alias, so a brand override flows through (no color-mix)", () => {
    expect(indexHtml).not.toMatch(/color-mix/);
    expect(cssText("genui-page")).not.toMatch(/color-mix/);
  });
});

describe("chart aspect in auto-height flow and wizard children", () => {
  it("sets --lu-chart-aspect on flow children and container-role descendants", () => {
    const css = cssText("dashboard-canvas").replace(/\s+/g, " ");
    expect(css).toMatch(
      /\[data-layout="flex"\] > \[data-widget-id\], \[data-container-role\] \[data-widget-id\] \{ --lu-chart-aspect: 3 \/ 1; \}/
    );
  });
});
