import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServerI18n } from "./node.js";

let dir: string;

/** The layout: locale is the FOLDER, file name is the namespace (PRD §15, §17). */
function writeLocale(tag: string, catalog: Record<string, unknown>, namespace = "genui"): void {
  fs.mkdirSync(path.join(dir, tag), { recursive: true });
  fs.writeFileSync(path.join(dir, tag, `${namespace}.json`), JSON.stringify(catalog), "utf8");
}

/** The layout before that — still read, so an upgrade cannot drop a language. */
function writeFlatLocale(tag: string, catalog: Record<string, unknown>): void {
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

describe("locales supported without a catalogue file", () => {
  it("offers a configured locale that has no file yet", () => {
    // Generated dashboard content is translated at runtime and needs no catalogue,
    // so a locale must be negotiable before the translation team ships one.
    const i18n = createServerI18n({ dir, additional: ["de"] });
    expect(i18n.available()).toEqual(["en", "de"]);
    expect(i18n.forRequest({ "accept-language": "de" }).locale).toBe("de");
  });

  it("renders English for its chrome until the file lands", () => {
    const i18n = createServerI18n({ dir, additional: ["de"] });
    expect(i18n.forLocale("de")("Generate")).toBe("Generate");
  });

  it("does not duplicate a locale that has both a file and a config entry", () => {
    writeLocale("de", { Generate: "Erzeugen" });
    const i18n = createServerI18n({ dir, additional: ["de"] });
    expect(i18n.available()).toEqual(["en", "de"]);
    expect(i18n.forLocale("de")("Generate")).toBe("Erzeugen");
  });
});

describe("picking up a file that lands later", () => {
  it("serves a locale added after it was already read as empty", async () => {
    // The workflow this exists for: a locale is supported, viewers see English
    // chrome, and then the translation team ships the file. Without re-reading,
    // the empty first read would stick until a restart.
    const i18n = createServerI18n({ dir, additional: ["de"], rescanMs: 0 });
    expect(i18n.forLocale("de")("Generate")).toBe("Generate");

    writeLocale("de", { Generate: "Erzeugen" });
    expect(i18n.catalog("de")).toEqual({ Generate: "Erzeugen" });
    // The bound translator must follow the file too, not keep the old catalogue.
    expect(i18n.forLocale("de")("Generate")).toBe("Erzeugen");
  });

  it("picks up an EDITED file, not just a new one", async () => {
    writeLocale("de", { Generate: "Erzeugen" });
    const i18n = createServerI18n({ dir, rescanMs: 0 });
    expect(i18n.forLocale("de")("Generate")).toBe("Erzeugen");

    // A distinct mtime — some filesystems have coarse timestamps.
    await new Promise((r) => setTimeout(r, 12));
    writeLocale("de", { Generate: "Neu erzeugen" });
    expect(i18n.forLocale("de")("Generate")).toBe("Neu erzeugen");
  });

  it("does not re-read within the rescan window", async () => {
    writeLocale("de", { Generate: "Erzeugen" });
    const i18n = createServerI18n({ dir, rescanMs: 60_000 });
    expect(i18n.forLocale("de")("Generate")).toBe("Erzeugen");
    await new Promise((r) => setTimeout(r, 12));
    writeLocale("de", { Generate: "Neu erzeugen" });
    expect(i18n.forLocale("de")("Generate")).toBe("Erzeugen");
  });
});

describe("the manifest never goes stale", () => {
  it("sees a locale shipped after the last scan, without waiting for the window", async () => {
    // The listing is how a client learns a language exists. Serving one taken up to
    // rescanMs ago hid a newly dropped locale from the picker — the "no redeploy"
    // promise is only true if this reads the directory when it is asked.
    const i18n = createServerI18n({ dir, rescanMs: 60_000 });
    expect(i18n.manifest()).toEqual({ locales: ["en"] });

    writeLocale("de", { Generate: "Erzeugen" });
    expect(i18n.manifest()).toEqual({ locales: ["en", "de"] });
  });

  it("still lets available() use the cached listing on the hot path", () => {
    // Every request resolves a locale through available(); that one may be cached.
    const i18n = createServerI18n({ dir, rescanMs: 60_000 });
    expect(i18n.available()).toEqual(["en"]);
    writeLocale("de", {});
    expect(i18n.available()).toEqual(["en"]);
    expect(i18n.available(true)).toEqual(["en", "de"]);
  });
});

describe("locale is the folder, namespace is the file name", () => {
  it("discovers a locale from its directory", () => {
    writeLocale("de-DE", { Generate: "Erzeugen" });
    const i18n = createServerI18n({ dir });
    expect(i18n.available()).toContain("de-DE");
    expect(i18n.catalog("de-DE")).toEqual({ Generate: "Erzeugen" });
  });

  it("merges every namespace a locale has, so t() need not know the file", () => {
    writeLocale("de", { Generate: "Erzeugen" }, "genui");
    writeLocale("de", { Revenue: "Umsatz" }, "revenue-dashboard");
    const i18n = createServerI18n({ dir });
    expect(i18n.catalog("de")).toEqual({ Generate: "Erzeugen", Revenue: "Umsatz" });
    expect(i18n.namespaces("de")).toEqual(["genui", "revenue-dashboard"]);
  });

  it("serves one namespace on its own, as it is on disk", () => {
    writeLocale("de", { Generate: "Erzeugen" }, "genui");
    writeLocale("de", { Revenue: "Umsatz" }, "revenue-dashboard");
    const i18n = createServerI18n({ dir });
    expect(i18n.namespaceCatalog("de", "revenue-dashboard")).toEqual({ Revenue: "Umsatz" });
  });

  it("resolves a collision to the first namespace by name, not the last read", () => {
    // So adding a namespace can never change what an existing string renders as.
    writeLocale("de", { Revenue: "Umsatz (a)" }, "a-first");
    writeLocale("de", { Revenue: "Umsatz (z)" }, "z-last");
    expect(createServerI18n({ dir }).catalog("de").Revenue).toBe("Umsatz (a)");
  });

  it("reads the §48.3 envelope as readily as a flat map", () => {
    writeLocale("de", {
      namespace: "genui",
      locale: "de",
      version: "18",
      messages: { Generate: "Erzeugen" },
    });
    expect(createServerI18n({ dir }).catalog("de")).toEqual({ Generate: "Erzeugen" });
  });

  it("refuses a namespace that would climb out of the directory", () => {
    // Both halves reach us from a URL.
    const i18n = createServerI18n({ dir });
    expect(i18n.namespaceCatalog("de", "../../secrets")).toEqual({});
    expect(i18n.namespaceCatalog("../..", "genui")).toEqual({});
  });
});

describe("the layout that came before", () => {
  it("still reads a flat locale file, so an upgrade drops no language", () => {
    // The symptom otherwise is an entire locale quietly rendering English, which
    // is the exact failure this system exists to prevent.
    writeFlatLocale("de", { Generate: "Erzeugen" });
    const i18n = createServerI18n({ dir });
    expect(i18n.available()).toContain("de");
    expect(i18n.catalog("de")).toEqual({ Generate: "Erzeugen" });
  });

  it("prefers the folder when a locale exists in both layouts", () => {
    writeFlatLocale("de", { Generate: "old" });
    writeLocale("de", { Generate: "new" });
    expect(createServerI18n({ dir }).catalog("de")).toEqual({ Generate: "new" });
  });
});

describe("a resource that carries source hashes", () => {
  // What `i18n:package --import` writes. Reading only plain strings dropped
  // every stamped entry SILENTLY — the file was present, well-formed and fully
  // translated, the catalogue came back EMPTY, and the page rendered English
  // with nothing anywhere reporting a problem.
  it("reads the entry form, not just plain strings", () => {
    writeLocale("fr-FR", {
      namespace: "genui",
      locale: "fr-FR",
      version: "1",
      messages: {
        "data.sku": { message: "Réf.", sourceHash: "abc123" },
        "data.product": "Produit",
      },
    });
    expect(createServerI18n({ dir }).catalog("fr-FR")).toEqual({
      "data.sku": "Réf.",
      "data.product": "Produit",
    });
  });

  it("still skips a value that is neither, rather than rendering an object", () => {
    writeLocale("fr-FR", { messages: { a: { note: "no message field" }, b: "Bien" } });
    expect(createServerI18n({ dir }).catalog("fr-FR")).toEqual({ b: "Bien" });
  });
});

describe("files in locales/ that are not catalogues", () => {
  it("does not offer spec.json or keys.json as languages", () => {
    // Both are well-formed locale TAGS as far as a regex is concerned, so they
    // were being listed in the language picker.
    fs.writeFileSync(path.join(dir, "spec.json"), "{}", "utf8");
    fs.writeFileSync(path.join(dir, "keys.json"), "[]", "utf8");
    fs.writeFileSync(path.join(dir, "glossary.json"), "{}", "utf8");
    fs.writeFileSync(path.join(dir, "policy.json"), "{}", "utf8");
    writeLocale("de", { Generate: "Erzeugen" });
    expect(createServerI18n({ dir }).available()).toEqual(["en", "de"]);
  });
});

// A catalogue's keys are source strings, some model-written: a key that names an
// Object.prototype member is a key like any other. A plain `{}` swallowed "__proto__" at load
// (its setter) and the merge's `k in merged` dropped "constructor"/"toString" as present.
describe("keys that name Object.prototype members", () => {
  const RAW = '{"__proto__":"Prototyp","constructor":"Konstruktor","toString":"zuText"}';

  function expectLoaded(catalog: Record<string, string>): void {
    for (const [k, v] of Object.entries(JSON.parse(RAW) as Record<string, string>)) {
      expect(Object.hasOwn(catalog, k)).toBe(true);
      expect(catalog[k]).toBe(v);
    }
  }

  it("load and translate from a flat file", () => {
    fs.mkdirSync(path.join(dir, "de"), { recursive: true });
    fs.writeFileSync(path.join(dir, "de", "genui.json"), RAW, "utf8");
    const i18n = createServerI18n({ dir });
    expectLoaded(i18n.catalog("de"));
    const t = i18n.forLocale("de");
    for (const k of ["__proto__", "constructor", "toString"]) {
      expect(t(k)).toBe(JSON.parse(RAW)[k]);
    }
  });

  it("load from the §48.3 envelope and survive the multi-namespace merge", () => {
    fs.mkdirSync(path.join(dir, "de"), { recursive: true });
    fs.writeFileSync(path.join(dir, "de", "a.json"), `{"messages":${RAW}}`, "utf8");
    fs.writeFileSync(path.join(dir, "de", "b.json"), '{"Generate":"Erzeugen"}', "utf8");
    const i18n = createServerI18n({ dir });
    expectLoaded(i18n.namespaceCatalog("de", "a"));
    const merged = i18n.catalog("de");
    expectLoaded(merged);
    expect(merged.Generate).toBe("Erzeugen");
    expect(i18n.forLocale("de")("constructor")).toBe("Konstruktor");
  });

  it("an absent prototype-named key still falls back to the key", () => {
    writeLocale("de", { Generate: "Erzeugen" });
    const t = createServerI18n({ dir }).forLocale("de");
    for (const k of ["__proto__", "constructor", "toString"]) expect(t(k)).toBe(k);
  });
});
