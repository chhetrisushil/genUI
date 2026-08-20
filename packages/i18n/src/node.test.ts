import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServerI18n } from "./node.js";

let dir: string;

function writeLocale(tag: string, catalog: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dir, `${tag}.json`), JSON.stringify(catalog), "utf8");
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "genui-locales-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("createServerI18n", () => {
  it("discovers locales from the directory, source locale first", () => {
    writeLocale("de", { Generate: "Erzeugen" });
    writeLocale("fr", { Generate: "Générer" });
    expect(createServerI18n({ dir }).available()).toEqual(["en", "de", "fr"]);
  });

  it("offers English even with no locale files at all", () => {
    // Deploying before any translation exists must not break the server: t() falls
    // back to the key, so an empty catalogue is a complete English catalogue.
    const i18n = createServerI18n({ dir });
    expect(i18n.available()).toEqual(["en"]);
    expect(i18n.forLocale("en")("Generate")).toBe("Generate");
  });

  it("survives a missing directory entirely", () => {
    const i18n = createServerI18n({ dir: path.join(dir, "nope") });
    expect(i18n.available()).toEqual(["en"]);
    expect(i18n.forLocale("en")("Generate")).toBe("Generate");
  });

  it("binds a translator per locale", () => {
    writeLocale("de", { Generate: "Erzeugen" });
    const i18n = createServerI18n({ dir });
    expect(i18n.forLocale("de")("Generate")).toBe("Erzeugen");
    expect(i18n.forLocale("en")("Generate")).toBe("Generate");
  });

  it("keeps concurrent locales independent — no ambient current locale", () => {
    writeLocale("de", { Generate: "Erzeugen" });
    writeLocale("fr", { Generate: "Générer" });
    const i18n = createServerI18n({ dir });
    const de = i18n.forLocale("de");
    const fr = i18n.forLocale("fr");
    // Interleaved exactly as two in-flight requests would be.
    expect([de("Generate"), fr("Generate"), de("Generate")]).toEqual([
      "Erzeugen",
      "Générer",
      "Erzeugen",
    ]);
  });

  it("resolves a locale from Accept-Language", () => {
    writeLocale("de", { Generate: "Erzeugen" });
    const i18n = createServerI18n({ dir });
    const { locale, t } = i18n.forRequest({ "accept-language": "de-AT,de;q=0.9,en;q=0.5" });
    expect(locale).toBe("de");
    expect(t("Generate")).toBe("Erzeugen");
  });

  it("lets an explicit override outrank the header", () => {
    writeLocale("de", { Generate: "Erzeugen" });
    writeLocale("fr", { Generate: "Générer" });
    const i18n = createServerI18n({ dir });
    expect(i18n.forRequest({ "accept-language": "fr" }, "de").locale).toBe("de");
  });

  it("falls back to English for a request that asks for nothing we have", () => {
    writeLocale("de", {});
    const i18n = createServerI18n({ dir });
    expect(i18n.forRequest({ "accept-language": "ja,ko;q=0.8" }).locale).toBe("en");
    expect(i18n.forRequest({}).locale).toBe("en");
  });

  describe("catalogue reading", () => {
    it("refuses a locale name that is not a bare tag", () => {
      // This value arrives from a URL path, so it must never reach the filesystem.
      fs.writeFileSync(path.join(dir, "secret.json"), JSON.stringify({ a: "b" }), "utf8");
      const i18n = createServerI18n({ dir });
      expect(i18n.catalog("../secret")).toEqual({});
      expect(i18n.catalog("..%2Fsecret")).toEqual({});
      expect(i18n.catalog("/etc/passwd")).toEqual({});
    });

    it("returns an empty catalogue for a malformed file rather than throwing", () => {
      fs.writeFileSync(path.join(dir, "de.json"), "{ not json", "utf8");
      expect(createServerI18n({ dir }).catalog("de")).toEqual({});
    });

    it("drops non-string values so nothing renders as [object Object]", () => {
      writeLocale("de", { Good: "Gut", Nested: { a: 1 }, Numeric: 3 });
      expect(createServerI18n({ dir }).catalog("de")).toEqual({ Good: "Gut" });
    });

    it("returns an empty catalogue for an unknown locale", () => {
      expect(createServerI18n({ dir }).catalog("xx")).toEqual({});
    });
  });

  it("picks up a newly shipped locale after reload", () => {
    const i18n = createServerI18n({ dir });
    expect(i18n.available()).toEqual(["en"]);
    writeLocale("de", { Generate: "Erzeugen" });
    i18n.reload();
    expect(i18n.available()).toEqual(["en", "de"]);
    expect(i18n.forLocale("de")("Generate")).toBe("Erzeugen");
  });

  it("rescans on its own once the cache window has passed", () => {
    const i18n = createServerI18n({ dir, rescanMs: 0 });
    expect(i18n.available()).toEqual(["en"]);
    writeLocale("de", {});
    expect(i18n.available()).toEqual(["en", "de"]);
  });

  it("reports the manifest the client fetches", () => {
    writeLocale("de", {});
    expect(createServerI18n({ dir }).manifest()).toEqual({ locales: ["en", "de"] });
  });
});
