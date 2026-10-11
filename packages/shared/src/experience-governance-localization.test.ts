import { describe, expect, it } from "vitest";
import {
  checkExperienceLocalization,
  experienceMessages,
} from "./experience-governance-localization.js";
import { runExperienceChecks } from "./experience-governance.js";
import { bare, cont, experience, sem, text } from "./experience.test-support.js";
import type { RegistrySnapshot } from "./governance.js";

// governance-localization.test.ts over `Experience`: the title is the node's label, a bare string is
// `key = text`, and there are no params (loom-ui's text has none; the converter refuses them, U4).

type Title = { key: string; fallback: string };
const exp = (...titles: Title[]) =>
  experience({
    root: cont(
      "root",
      "U",
      titles.map((t, i) => sem(`w${i}`, "G", { label: t }))
    ),
    providers: {},
  });
const withProps = (...props: Record<string, unknown>[]) =>
  experience({
    root: cont(
      "root",
      "U",
      props.map((p, i) => sem(`w${i}`, "G", { props: p }))
    ),
    providers: {},
  });

describe("a well-formed experience", () => {
  it("passes, and says what it did not check", () => {
    const check = checkExperienceLocalization(
      exp(text("widget.revenue", "Revenue"), bare("Orders"))
    );
    expect(check.status).toBe("pass");
    expect(check.detail).toMatch(/stress test/);
    expect(check.detail).toMatch(/^2 message\(s\) checked/);
  });
  it("passes an experience with no text at all", () => {
    expect(checkExperienceLocalization(withProps({})).detail).toMatch(/^0 message\(s\) checked/);
  });
});

describe("§12 — a message must be renderable with no locale resource", () => {
  it("fails an empty fallback under a key", () => {
    const check = checkExperienceLocalization(exp(text("widget.revenue", "")));
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/empty defaultMessage/);
  });
  it("does not fail an empty bare string (nothing to render, nothing to translate)", () => {
    expect(checkExperienceLocalization(exp(bare(""))).status).toBe("pass");
  });
});

describe("keys", () => {
  it("fails a key that is not usable as an identifier", () => {
    for (const key of ["has spaces", "trailing."]) {
      expect(checkExperienceLocalization(exp(text(key, "Revenue"))).status).toBe("fail");
    }
  });
  it("does not hold a bare string to the key rules, because its key is its text", () => {
    // key === fallback ("Revenue by region" has spaces): it is a bare string, not a bad key.
    expect(checkExperienceLocalization(exp(bare("Revenue by region"))).status).toBe("pass");
  });
  it("fails a minted key whose fallback is the key itself (the old 'defaultMessage is the key')", () => {
    const r = checkExperienceLocalization(exp(text("widget.revenue", "widget.revenue")));
    expect(r.status).toBe("fail");
    expect(r.detail).toContain('defaultMessage is the key ("widget.revenue")');
  });
  it("keeps a single English word whose key is its text bare", () => {
    expect(checkExperienceLocalization(exp(text("Revenue", "Revenue"))).status).toBe("pass");
  });
  it("fails two different strings sharing one key", () => {
    const check = checkExperienceLocalization(
      exp(text("widget.x", "Revenue"), text("widget.x", "Orders"))
    );
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/duplicate key/);
  });
  it("allows the same key for the same text, which is just reuse", () => {
    const check = checkExperienceLocalization(
      exp(text("widget.x", "Revenue"), text("widget.x", "Revenue"))
    );
    expect(check.status).toBe("pass");
  });
});

describe("ICU", () => {
  it("fails a message that does not parse", () => {
    expect(checkExperienceLocalization(exp(bare("{count, plural, other {# orders"))).status).toBe(
      "fail"
    );
  });
  it("fails a plural with no other arm", () => {
    const check = checkExperienceLocalization(exp(bare("{count, plural, one {# order}}")));
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/"other" arm/);
  });
  it("passes a complete plural", () => {
    const check = checkExperienceLocalization(
      exp(bare("{count, plural, =0 {No orders} one {# order} other {# orders}}"))
    );
    expect(check.status).toBe("pass");
  });
  it("checks the ICU of a keyed message too", () => {
    expect(checkExperienceLocalization(exp(text("k.a", "{count, plural, one {x}}"))).status).toBe(
      "fail"
    );
  });
});

describe("presentation baked into source text", () => {
  const warnsAbout = (t: string) => checkExperienceLocalization(exp(bare(t)));
  it("catches formatting that cannot be undone downstream", () => {
    for (const t of [
      "Revenue: $1,234.56",
      "Total 1,234,567",
      "As of 03/14/2026",
      "Format: MM/DD/YYYY",
      "Updated 9:00 PST",
      "Window UTC-8",
      "Revenue 1200 EUR",
    ])
      expect(warnsAbout(t).status).toBe("warn");
  });
  it("does not cry wolf over ordinary titles", () => {
    for (const t of [
      "Revenue by region",
      "Top 10 products",
      "Last 30 days",
      "Q3 2026 summary",
      "Stock below 500",
    ])
      expect(warnsAbout(t).status).toBe("pass");
  });
  it("warns rather than fails, because a heuristic can be wrong", () => {
    expect(warnsAbout("Revenue: $1,234.56").status).not.toBe("fail");
  });
});

describe("where a message can live", () => {
  it("checks a container's title", () => {
    const e = experience({
      root: cont("root", "U", [], { title: text("section.a", "") }),
      providers: {},
    });
    const check = checkExperienceLocalization(e);
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("container root.title");
  });
  it("checks a text-bearing prop, bare or keyed", () => {
    expect(checkExperienceLocalization(withProps({ text: "{n, plural, one {x}}" })).status).toBe(
      "fail"
    );
    expect(checkExperienceLocalization(withProps({ headline: text("k.h", "") })).status).toBe(
      "fail"
    );
  });
  it("ignores props that are configuration rather than prose", () => {
    const check = checkExperienceLocalization(
      withProps({ hiddenColumns: ["1,234"], tool: "get_sales" })
    );
    expect(check.status).toBe("pass");
  });
  it("locates a title the way the old report did, as widget <id>.props.title", () => {
    const where = experienceMessages(exp(bare("Revenue"))).map((m) => m.where);
    expect(where).toEqual(["widget w0.props.title"]);
  });
  it("stops scanning at depth 6 (a hostile prop bag cannot run it away)", () => {
    let deep: unknown = text("k.deep", "");
    for (let i = 0; i < 20; i++) deep = { n: deep };
    expect(checkExperienceLocalization(withProps({ x: deep })).status).toBe("pass");
  });
});

describe("wired into the gate, not merely written", () => {
  const REGISTRY: RegistrySnapshot = { tools: [] };
  const coverage = {
    catalog: { id: "c", entries: [] },
    kinds: new Set<string>(),
  };
  it("runs as part of presubmit", () => {
    const checks = runExperienceChecks(exp(bare("Revenue")), REGISTRY, coverage);
    expect(checks.map((c) => c.id)).toContain("localization");
  });
  it("can actually block a promotion", () => {
    const broken = exp(text("widget.revenue", ""));
    const checks = runExperienceChecks(broken, REGISTRY, coverage);
    expect(checks.find((c) => c.id === "localization")?.status).toBe("fail");
  });
});
