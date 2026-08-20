import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appDb } from "../app/store/db";
import {
  getTranslations,
  listMachineTranslations,
  putTranslations,
  sourceHash,
} from "../app/store/translations";
import { migrateLoomDb } from "./db";

// The translation cache against the real schema. The interesting behaviour is all
// in the SQL — the upsert's human-wins clause, and the hash/source-text agreement —
// so it is exercised here rather than mocked.

let pool: Pool;

beforeAll(async () => {
  pool = await migrateLoomDb();
});

afterAll(async () => {
  await pool.end();
});

const LOCALE = "de-TEST";

beforeEach(async () => {
  await appDb.query("DELETE FROM app.translations WHERE locale = $1", [LOCALE]);
});

describe("the translation cache", () => {
  it("round-trips a batch", async () => {
    await putTranslations(LOCALE, [
      { sourceText: "Revenue", translated: "Umsatz" },
      { sourceText: "Orders", translated: "Bestellungen" },
    ]);
    expect(await getTranslations(LOCALE, ["Revenue", "Orders"])).toEqual({
      Revenue: "Umsatz",
      Orders: "Bestellungen",
    });
  });

  it("returns only what it has, so the caller can ask about a whole page", async () => {
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "Umsatz" }]);
    expect(await getTranslations(LOCALE, ["Revenue", "Never seen"])).toEqual({
      Revenue: "Umsatz",
    });
  });

  it("is scoped per locale", async () => {
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "Umsatz" }]);
    expect(await getTranslations("fr-TEST", ["Revenue"])).toEqual({});
  });

  it("is shared across dashboards — the point of hashing the text", async () => {
    // Nothing here is keyed by dashboard: one write serves every dashboard that
    // ever uses the same words, which is what bounds the cost of this feature.
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "Umsatz" }]);
    expect(await getTranslations(LOCALE, ["Revenue"])).toEqual({ Revenue: "Umsatz" });
    expect(await getTranslations(LOCALE, ["Revenue"])).toEqual({ Revenue: "Umsatz" });
  });

  it("lets a later machine translation replace an earlier one", async () => {
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "Erlöse" }]);
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "Umsatz" }]);
    expect(await getTranslations(LOCALE, ["Revenue"])).toEqual({ Revenue: "Umsatz" });
  });

  it("never lets a machine translation overwrite a human-reviewed one", async () => {
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "Erlöse" }], "human");
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "MACHINE" }]);
    expect(await getTranslations(LOCALE, ["Revenue"])).toEqual({ Revenue: "Erlöse" });
  });

  it("lets a human correction overwrite the machine's", async () => {
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "MACHINE" }]);
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "Erlöse" }], "human");
    expect(await getTranslations(LOCALE, ["Revenue"])).toEqual({ Revenue: "Erlöse" });
  });

  it("ignores a stored row whose source text does not match the hash", async () => {
    // The hash is truncated, so a collision is astronomically unlikely rather than
    // impossible. Showing one dashboard's words on another's is not a failure mode
    // worth leaving open, so the read verifies the text as well.
    await appDb.query(
      `INSERT INTO app.translations (source_hash, locale, source_text, translated, provenance)
       VALUES ($1, $2, $3, $4, 'machine')`,
      [sourceHash("Revenue"), LOCALE, "A DIFFERENT STRING", "Umsatz"]
    );
    expect(await getTranslations(LOCALE, ["Revenue"])).toEqual({});
  });

  it("skips blank entries rather than caching an empty translation", async () => {
    await putTranslations(LOCALE, [
      { sourceText: "Revenue", translated: "" },
      { sourceText: "", translated: "Umsatz" },
    ]);
    expect(await getTranslations(LOCALE, ["Revenue", ""])).toEqual({});
  });

  it("handles an empty request without a query", async () => {
    expect(await getTranslations(LOCALE, [])).toEqual({});
  });

  it("lists machine rows for review, excluding human ones", async () => {
    await putTranslations(LOCALE, [{ sourceText: "Revenue", translated: "Umsatz" }]);
    await putTranslations(LOCALE, [{ sourceText: "Orders", translated: "Bestellungen" }], "human");
    const listed = await listMachineTranslations(LOCALE);
    expect(listed).toEqual([
      { sourceText: "Revenue", translated: "Umsatz", provenance: "machine" },
    ]);
  });
});
