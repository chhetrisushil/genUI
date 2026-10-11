// ── The "no v_ pointer can be written again" CHECK constraints (6.3 X1) ───────────────────────────
// Lives OUTSIDE `store/migrations/**` on purpose: the baseline schema (`migrate.ts`) adds these to a
// FRESH database, and the drop migration adds them to an old one, so the two must read ONE list.
// (The G-F2 fence forbids a live module importing `store/migrations/**`.)
//
// A pointer column that names a version may hold ONLY a `sha256:<64 hex>` content address; the one
// array column (`authoring_versions.parents`) may hold only an array of them. `old_hash` /
// `old_version` / `old_report` columns are deliberately NOT checked: they hold the retired addresses.

import type { Queryable } from "./content";

export const NEW_HASH_REGEX = "^sha256:[0-9a-f]{64}$";

export interface NewHashCheck {
  table: string;
  column: string;
  /** `array` = a jsonb array whose every element is a sha256 address. Default: a text column. */
  shape?: "text" | "array";
}

export const NEW_HASH_CHECKS: readonly NewHashCheck[] = [
  { table: "blueprint_lineages", column: "genesis_version" },
  { table: "blueprint_lineages", column: "head_version" },
  { table: "blueprint_lineages", column: "forked_from" },
  { table: "blueprint_operations", column: "base_version" },
  { table: "blueprint_operations", column: "result_version" },
  { table: "presubmit_reports", column: "version_hash" },
  { table: "approvals", column: "version_hash" },
  { table: "blueprint_promotions", column: "version_hash" },
  { table: "authoring_versions", column: "version_hash" },
  { table: "authoring_versions", column: "parents", shape: "array" },
  { table: "authoring_report_map", column: "new_version" },
];

export const checkName = (t: NewHashCheck): string => `chk_${t.table}_${t.column}_new_hash`;

/**
 * The CHECK expression. `array`: an array, and no element that is not a string matching the regex.
 * `strict` so a nested array is an element (lax mode would unwrap it and check its members), and
 * `silent` so a non-array cannot raise a jsonpath error (it is already false by `jsonb_typeof`).
 */
export const checkExpr = (t: NewHashCheck): string =>
  t.shape === "array"
    ? `jsonb_typeof(${t.column}) = 'array' AND NOT jsonb_path_exists(${t.column}, 'strict $[*] ? (!(@.type() == "string" && @ like_regex "${NEW_HASH_REGEX}"))', '{}', true)`
    : `${t.column} ~ '${NEW_HASH_REGEX}'`;

/** The tables the CHECKs are added to (the drop locks them). */
export const NEW_HASH_TABLES: readonly string[] = [...new Set(NEW_HASH_CHECKS.map((t) => t.table))];

export const addCheckSql = (t: NewHashCheck): string =>
  `ALTER TABLE app.${t.table} ADD CONSTRAINT ${checkName(t)} CHECK (${checkExpr(t)}) NOT VALID`;
export const validateCheckSql = (t: NewHashCheck): string =>
  `ALTER TABLE app.${t.table} VALIDATE CONSTRAINT ${checkName(t)}`;

/**
 * Adds every CHECK that is not there yet (idempotent BY NAME). `strict` (the drop migration):
 * a violating row throws and the caller's transaction rolls back. Not strict (the baseline of a fresh
 * database): a violating row leaves the constraint NOT VALID - it still guards every new write - and
 * the boot guard's own schema/record check reports the database; booting must not crash on it.
 * Returns the names of all the constraints now present.
 */
export async function addNewHashChecks(
  db: Queryable,
  opts: { strict: boolean }
): Promise<string[]> {
  const names: string[] = [];
  for (const t of NEW_HASH_CHECKS) {
    const name = checkName(t);
    const have = await db.query(
      "SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass",
      [name, `app.${t.table}`]
    );
    if ((have.rowCount ?? 0) === 0) {
      try {
        await db.query(addCheckSql(t));
      } catch (e) {
        // two processes booting a fresh database at once: the loser finds it already there
        if ((e as { code?: string }).code !== "42710" || opts.strict) throw e;
      }
      try {
        await db.query(validateCheckSql(t));
      } catch (e) {
        if (opts.strict || (e as { code?: string }).code !== "23514") throw e;
      }
    }
    names.push(name);
  }
  return names;
}
