import { describe, expect, it } from "vitest";
import { formatMessage, isPlainMessage, parseMessage } from "./format.js";

describe("formatMessage", () => {
  it("passes plain text through untouched", () => {
    expect(formatMessage("Generate", "en")).toBe("Generate");
  });

  it("interpolates named arguments", () => {
    expect(formatMessage("Hi {name}, welcome back", "en", { name: "Ada" })).toBe(
      "Hi Ada, welcome back"
    );
  });

  it("renders a missing argument as its own placeholder rather than undefined", () => {
    expect(formatMessage("Hi {name}", "en", {})).toBe("Hi {name}");
  });

  it("formats numbers for the locale", () => {
    expect(formatMessage("{n, number} rows", "en", { n: 12345.5 })).toBe("12,345.5 rows");
    expect(formatMessage("{n, number} rows", "de", { n: 12345.5 })).toBe("12.345,5 rows");
    expect(formatMessage("{n, number, percent}", "en", { n: 0.42 })).toBe("42%");
  });

  it("formats dates for the locale", () => {
    const d = new Date("2026-03-04T00:00:00Z");
    expect(formatMessage("{d, date, short}", "en-US", { d })).toMatch(/3\/[34]\/26/);
    expect(formatMessage("{d, date, short}", "en-GB", { d })).toMatch(/0?[34]\/03\/2026/);
  });

  describe("plurals", () => {
    const msg = "{count, plural, =0 {No rows} one {# row} other {# rows}}";

    it("selects the exact arm before the category arm", () => {
      expect(formatMessage(msg, "en", { count: 0 })).toBe("No rows");
    });

    it("selects by CLDR category and substitutes #", () => {
      expect(formatMessage(msg, "en", { count: 1 })).toBe("1 row");
      expect(formatMessage(msg, "en", { count: 7 })).toBe("7 rows");
    });

    it("formats # for the locale", () => {
      expect(formatMessage(msg, "de", { count: 4321 })).toBe("4.321 rows");
    });

    it("honours categories English does not have", () => {
      // Polish has one/few/many; a catalogue that supplies them must get them used.
      const pl = "{n, plural, one {# wiersz} few {# wiersze} many {# wierszy} other {# wiersza}}";
      expect(formatMessage(pl, "pl", { n: 1 })).toBe("1 wiersz");
      expect(formatMessage(pl, "pl", { n: 3 })).toBe("3 wiersze");
      expect(formatMessage(pl, "pl", { n: 25 })).toBe("25 wierszy");
    });

    it("supports ordinals", () => {
      const ord = "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}";
      expect(formatMessage(ord, "en", { n: 1 })).toBe("1st");
      expect(formatMessage(ord, "en", { n: 22 })).toBe("22nd");
      expect(formatMessage(ord, "en", { n: 11 })).toBe("11th");
    });

    it("nests other arguments inside an arm", () => {
      expect(
        formatMessage("{n, plural, one {# of {total}} other {# of {total}}}", "en", {
          n: 3,
          total: 9,
        })
      ).toBe("3 of 9");
    });
  });

  describe("select", () => {
    const msg = "{state, select, draft {Draft} published {Published} other {Unknown}}";

    it("picks the matching arm", () => {
      expect(formatMessage(msg, "en", { state: "published" })).toBe("Published");
    });

    it("falls back to other for an unlisted value", () => {
      expect(formatMessage(msg, "en", { state: "archived" })).toBe("Unknown");
    });
  });

  describe("escaping", () => {
    it("treats a lone apostrophe as literal so English prose is a safe key", () => {
      expect(formatMessage("Don't stop", "en")).toBe("Don't stop");
      expect(formatMessage("It's {name}'s dashboard", "en", { name: "Ada" })).toBe(
        "It's Ada's dashboard"
      );
    });

    it("escapes braces with an apostrophe", () => {
      expect(formatMessage("Use '{name}' as a token", "en")).toBe("Use {name} as a token");
    });

    it("unescapes a doubled apostrophe", () => {
      expect(formatMessage("two '' apostrophes", "en")).toBe("two ' apostrophes");
    });
  });

  describe("failure handling", () => {
    it("falls back to the raw message when the syntax is broken", () => {
      const broken = "{n, plural, one {oops}";
      const errors: unknown[] = [];
      expect(formatMessage(broken, "en", { n: 1 }, (e) => errors.push(e))).toBe(broken);
      expect(errors).toHaveLength(1);
    });

    it("falls back when a plural argument is not a number", () => {
      const msg = "{n, plural, one {# row} other {# rows}}";
      expect(formatMessage(msg, "en", { n: "many" })).toBe(msg);
    });

    it("reports an unbalanced closing brace", () => {
      expect(() => parseMessage("a } b")).toThrow(/unbalanced/);
    });

    it("requires an other arm", () => {
      expect(() => parseMessage("{n, plural, one {x}}")).toThrow(/other/);
    });
  });

  it("caches the parsed AST across calls", () => {
    const msg = "{n, plural, one {# row} other {# rows}}";
    expect(parseMessage(msg)).toBe(parseMessage(msg));
  });
});

describe("isPlainMessage", () => {
  it("is true only when there is no ICU syntax to interpret", () => {
    expect(isPlainMessage("Generate")).toBe(true);
    expect(isPlainMessage("Hi {name}")).toBe(false);
    expect(isPlainMessage("Don't")).toBe(false);
  });
});
