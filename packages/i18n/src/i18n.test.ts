import { describe, expect, it, vi } from "vitest";
import { I18n, type I18nIssue } from "./i18n.js";

const silent = (): void => {};

describe("I18n", () => {
  it("returns the English source when no catalogue is active", () => {
    const i18n = new I18n();
    expect(i18n.t("Generate")).toBe("Generate");
  });

  it("translates a key present in the catalogue", () => {
    const i18n = new I18n({ locale: "de", catalog: { Generate: "Erzeugen" } });
    expect(i18n.t("Generate")).toBe("Erzeugen");
  });

  it("falls back to English string-by-string for an incomplete catalogue", () => {
    const i18n = new I18n({ locale: "de", catalog: { Generate: "Erzeugen" }, onIssue: silent });
    expect(i18n.t("Generate")).toBe("Erzeugen");
    expect(i18n.t("Publish")).toBe("Publish");
  });

  it("treats a blank translation as untranslated", () => {
    // Translation tools routinely emit "" for a string nobody has got to yet.
    const i18n = new I18n({ locale: "de", catalog: { Publish: "" }, onIssue: silent });
    expect(i18n.t("Publish")).toBe("Publish");
  });

  it("formats the translation, not the source, with the active locale", () => {
    const i18n = new I18n({
      locale: "de",
      catalog: {
        "{n, plural, one {# row} other {# rows}}": "{n, plural, one {# Zeile} other {# Zeilen}}",
      },
    });
    expect(i18n.t("{n, plural, one {# row} other {# rows}}", { n: 1 })).toBe("1 Zeile");
    expect(i18n.t("{n, plural, one {# row} other {# rows}}", { n: 1234 })).toBe("1.234 Zeilen");
  });

  it("reports missing keys, but not while the source locale is active", () => {
    const issues: I18nIssue[] = [];
    const onIssue = (i: I18nIssue): void => void issues.push(i);

    new I18n({ locale: "en", onIssue }).t("Publish");
    expect(issues).toHaveLength(0);

    new I18n({ locale: "de", onIssue }).t("Publish");
    expect(issues).toEqual([{ kind: "missing", locale: "de", message: "Publish" }]);
  });

  it("reports a malformed translation and still renders the English shape", () => {
    const issues: I18nIssue[] = [];
    const i18n = new I18n({
      locale: "de",
      catalog: { "Hi {name}": "Hallo {name" },
      onIssue: (i) => void issues.push(i),
    });
    // A translator's unclosed brace must look wrong, not blank the screen.
    expect(i18n.t("Hi {name}", { name: "Ada" })).toBe("Hallo {name");
    expect(issues[0]?.kind).toBe("malformed");
  });

  it("notifies subscribers on activate and stops after unsubscribe", () => {
    const i18n = new I18n();
    const listener = vi.fn();
    const off = i18n.subscribe(listener);

    i18n.activate("de", { Generate: "Erzeugen" });
    expect(listener).toHaveBeenCalledWith("de");
    expect(i18n.locale).toBe("de");
    expect(i18n.t("Generate")).toBe("Erzeugen");

    off();
    i18n.activate("fr", {});
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("does not notify when activating the locale already in effect", () => {
    const catalog = { Generate: "Erzeugen" };
    const i18n = new I18n({ locale: "de", catalog });
    const listener = vi.fn();
    i18n.subscribe(listener);
    i18n.activate("de", catalog);
    expect(listener).not.toHaveBeenCalled();
  });

  it("stays usable when destructured, since components pass t around as a callback", () => {
    const { t } = new I18n({ locale: "de", catalog: { Generate: "Erzeugen" } });
    const render = (label: string, fn: (s: string) => string): string => fn(label);
    expect(t("Generate")).toBe("Erzeugen");
    expect(render("Generate", t)).toBe("Erzeugen");
  });
});
