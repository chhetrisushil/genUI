import type { LocalizedValue } from "@genui/i18n";
import { describe, expect, it } from "vitest";
import type { Blueprint, LayoutNode } from "./blueprint.js";
import { checkLocalization } from "./governance-localization.js";
import { type ClientFloor, type RegistrySnapshot, runChecks, verdictOf } from "./governance.js";

function widget(id: string, props: Record<string, unknown>): LayoutNode {
  return {
    id,
    order: "G",
    kind: "widget",
    span: 6,
    component: { name: "metric_card", version: "1.0.0" },
    props,
  } as LayoutNode;
}

function bp(...props: Record<string, unknown>[]): Blueprint {
  return {
    blueprintId: "bp1",
    versionHash: "v1",
    parents: [],
    layout: {
      id: "root",
      order: "U",
      kind: "container",
      direction: "grid",
      span: 12,
      children: props.map((p, i) => widget(`w${i}`, p)),
    },
    providers: {},
    vocabularyFloor: { minSdkVersion: "1.0.0", components: [] },
    meta: { author: "u", createdAt: "2026-01-01T00:00:00Z", sourceKind: "prompt" },
  } as Blueprint;
}

const localized = (key: string, defaultMessage: string, params?: object): LocalizedValue =>
  ({ kind: "localized", key, defaultMessage, ...(params && { params }) }) as LocalizedValue;

describe("a well-formed blueprint", () => {
  it("passes, and says what it did not check", () => {
    const check = checkLocalization(
      bp({ title: localized("widget.revenue", "Revenue") }, { title: "Orders" })
    );
    expect(check.status).toBe("pass");
    // A green report must not imply coverage it does not have: overflow, RTL and
    // a11y need a rendered page, and saying so is the difference between "fine"
    // and "not looked at".
    expect(check.detail).toMatch(/stress test/);
  });
});

describe("§12 — a message must be renderable with no locale resource", () => {
  it("fails an empty defaultMessage", () => {
    // Renders blank in EVERY language, including English.
    const check = checkLocalization(bp({ title: localized("widget.revenue", "") }));
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/empty defaultMessage/);
  });

  it("fails a defaultMessage that is just the key", () => {
    // The field was filled to satisfy the type. It renders "widget.revenue".
    const check = checkLocalization(bp({ title: localized("widget.revenue", "widget.revenue") }));
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/is the key/);
  });
});

describe("keys", () => {
  it("fails a key that is not usable as an identifier", () => {
    for (const key of ["", "has spaces", "trailing."]) {
      expect(checkLocalization(bp({ title: localized(key, "Revenue") })).status).toBe("fail");
    }
  });

  it("fails two different strings sharing one key", () => {
    // Whichever is translated first wins and the other silently renders someone
    // else's words — in one language and not another.
    const check = checkLocalization(
      bp({ title: localized("widget.x", "Revenue") }, { title: localized("widget.x", "Orders") })
    );
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/duplicate key/);
  });

  it("allows the same key for the same text, which is just reuse", () => {
    const check = checkLocalization(
      bp({ title: localized("widget.x", "Revenue") }, { title: localized("widget.x", "Revenue") })
    );
    expect(check.status).toBe("pass");
  });
});

describe("ICU", () => {
  it("fails a message that does not parse", () => {
    const check = checkLocalization(bp({ title: "{count, plural, other {# orders" }));
    expect(check.status).toBe("fail");
  });

  it("fails a plural with no other arm", () => {
    // Which values need an arm differs by language: this renders in English and
    // throws in Polish, so it cannot be caught by looking at English alone.
    const check = checkLocalization(bp({ title: "{count, plural, one {# order}}" }));
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/"other" arm/);
  });

  it("passes a complete plural", () => {
    const check = checkLocalization(
      bp({ title: "{count, plural, =0 {No orders} one {# order} other {# orders}}" })
    );
    expect(check.status).toBe("pass");
  });
});

describe("parameters must agree in both directions", () => {
  it("fails a placeholder with no binding", () => {
    const check = checkLocalization(
      bp({ title: localized("k.a", "Hello {name}", { other: { value: 1 } }) })
    );
    expect(check.status).toBe("fail");
    expect(check.detail).toMatch(/has no binding/);
  });

  it("warns about a binding nothing uses", () => {
    // Usually a typo, and always a value computed for nothing.
    const check = checkLocalization(
      bp({ title: localized("k.a", "Hello {name}", { name: { value: "x" }, spare: { value: 1 } }) })
    );
    expect(check.status).toBe("warn");
    expect(check.detail).toMatch(/never used/);
  });
});

describe("presentation baked into source text", () => {
  const warnsAbout = (text: string) => checkLocalization(bp({ title: text }));

  it("catches formatting that cannot be undone downstream", () => {
    // Once a tool has produced "$1,234.56" the number is gone and no locale can
    // recover it — which is why this is a gate and not a style note.
    expect(warnsAbout("Revenue: $1,234.56").status).toBe("warn");
    expect(warnsAbout("Total 1,234,567").status).toBe("warn");
    expect(warnsAbout("As of 03/14/2026").status).toBe("warn");
    expect(warnsAbout("Format: MM/DD/YYYY").status).toBe("warn");
    expect(warnsAbout("Updated 9:00 PST").status).toBe("warn");
    expect(warnsAbout("Window UTC-8").status).toBe("warn");
    expect(warnsAbout("Revenue 1200 EUR").status).toBe("warn");
  });

  it("does not cry wolf over ordinary titles", () => {
    for (const text of [
      "Revenue by region",
      "Top 10 products",
      "Last 30 days",
      "Q3 2026 summary",
      "Stock below 500",
    ]) {
      expect(warnsAbout(text).status).toBe("pass");
    }
  });

  it("warns rather than fails, because a heuristic can be wrong", () => {
    // §50 reserves failure for defects that are certainly defects. A product
    // genuinely called "1,000 Ways" should not be unpublishable.
    expect(warnsAbout("Revenue: $1,234.56").status).not.toBe("fail");
  });
});

describe("bare strings", () => {
  it("still checks text with no key, since most of the estate has none yet", () => {
    expect(checkLocalization(bp({ title: "{count, plural, one {x}}" })).status).toBe("fail");
  });

  it("ignores props that are configuration rather than prose", () => {
    const check = checkLocalization(bp({ hiddenColumns: ["1,234"], tool: "get_sales" }));
    expect(check.status).toBe("pass");
  });
});

describe("wired into the gate, not merely written", () => {
  const REGISTRY: RegistrySnapshot = { tools: [] };
  const FLOOR: ClientFloor = { minSdkVersion: "1.0.0", components: [] };

  it("runs as part of presubmit", () => {
    // A check nobody calls protects nothing.
    const checks = runChecks(bp({ title: "Revenue" }), REGISTRY, FLOOR);
    expect(checks.map((c) => c.id)).toContain("localization");
  });

  it("can actually block a promotion", () => {
    // §50: a build-time localization error fails presubmit. Asserted through the
    // real verdict rather than by reading the check's own status.
    const broken = bp({ title: localized("widget.revenue", "") });
    expect(verdictOf(runChecks(broken, REGISTRY, FLOOR))).toBe("fail");
  });
});
