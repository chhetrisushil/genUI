import { describe, expect, it } from "vitest";
import { findDashboard, parseCommand, plainText } from "./intent";

describe("plainText", () => {
  it("strips the mention that addressed the bot", () => {
    expect(plainText("<@U123ABC> revenue by region")).toBe("revenue by region");
    expect(plainText("<@U123ABC|genui> revenue")).toBe("revenue");
  });

  it("strips a mention whatever the id looks like — the fall-through costs a dashboard", () => {
    // Not hypothetical: an unstripped mention makes "list" unrecognisable, and
    // unrecognised text is treated as intent prose and generated.
    for (const id of ["U01ABC2DEF", "W123", "BOT_9", "U-legacy"]) {
      expect(parseCommand(`<@${id}> list`)).toEqual({ kind: "list" });
    }
  });

  it("keeps the label a human typed over Slack's auto-link", () => {
    expect(plainText("open <https://x.test/p/abc|Q3 board>")).toBe("open Q3 board");
    expect(plainText("see <https://x.test/p/abc>")).toBe("see https://x.test/p/abc");
  });
});

describe("parseCommand", () => {
  it("treats prose as the intent it is — that is the product", () => {
    expect(parseCommand("<@U1> revenue by region for the last 90 days")).toEqual({
      kind: "generate",
      prompt: "revenue by region for the last 90 days",
    });
  });

  it("recognises the explicit verbs without spending a generation", () => {
    expect(parseCommand("list")).toEqual({ kind: "list" });
    expect(parseCommand("<@U1> dashboards")).toEqual({ kind: "list" });
    expect(parseCommand("help")).toEqual({ kind: "help" });
    expect(parseCommand("<@U1>")).toEqual({ kind: "help" }); // a bare mention asks nothing
  });

  it("unwraps a build verb rather than feeding it back to the composer", () => {
    expect(parseCommand("build me a dashboard for Q3 revenue")).toEqual({
      kind: "generate",
      prompt: "Q3 revenue",
    });
    expect(parseCommand("create a sales overview")).toEqual({
      kind: "generate",
      prompt: "sales overview",
    });
  });

  it("opens by name, trimming the words that are not the name", () => {
    expect(parseCommand("open the Q3 board dashboard")).toEqual({
      kind: "open",
      query: "Q3 board",
    });
    expect(parseCommand("show me inventory health")).toEqual({
      kind: "open",
      query: "inventory health",
    });
  });

  it("reads bare prose in a bound thread as a refinement, not a new dashboard", () => {
    expect(parseCommand("add a bar chart by region", true)).toEqual({
      kind: "refine",
      instruction: "add a bar chart by region",
    });
    // …while the same words outside a thread start something new.
    expect(parseCommand("add a bar chart by region", false).kind).toBe("generate");
  });

  it("lets the explicit verbs escape a thread, so it is never a trap", () => {
    expect(parseCommand("list", true)).toEqual({ kind: "list" });
    expect(parseCommand("build a fresh inventory dashboard", true)).toEqual({
      kind: "generate",
      prompt: "fresh inventory dashboard",
    });
  });
});

describe("findDashboard", () => {
  const dashboards = [
    { token: "pub_1", title: "Sales Trends vs Inventory Levels" },
    { token: "pub_2", title: "Q3 Board" },
    { token: "pub_3", title: "Inventory Health" },
  ];

  it("matches an exact token or title first", () => {
    expect(findDashboard(dashboards, "pub_2")?.token).toBe("pub_2");
    expect(findDashboard(dashboards, "q3 board")?.token).toBe("pub_2");
  });

  it("picks the best word overlap for a partial name", () => {
    expect(findDashboard(dashboards, "inventory health")?.token).toBe("pub_3");
    expect(findDashboard(dashboards, "sales trends")?.token).toBe("pub_1");
  });

  it("prefers the title that answers the WHOLE query over one sharing a word", () => {
    const boards = [
      { token: "pub_a", title: "Published sales board" },
      { token: "pub_b", title: "Q3 Board" },
    ];
    // "board" alone matches both; only one is also about Q3 — and a length
    // filter would have discarded the two-character word that decides it.
    expect(findDashboard(boards, "Q3 board")?.token).toBe("pub_b");
  });

  it("ignores stopwords rather than matching on them", () => {
    expect(findDashboard(dashboards, "the inventory dashboard")?.token).toBe("pub_3");
  });

  it("returns nothing rather than a wrong guess", () => {
    expect(findDashboard(dashboards, "marketing funnel")).toBeUndefined();
    expect(findDashboard(dashboards, "")).toBeUndefined();
  });
});
