import * as fs from "node:fs";
import * as path from "node:path";
import {
  type CatalogDiff,
  coverage,
  diffCatalogs,
  extract,
  readCatalog,
  toSourceCatalog,
  writeCatalog,
} from "./extract.js";
import type { Catalog } from "./i18n.js";
import { SOURCE_LOCALE } from "./negotiate.js";
import { DEFAULT_NAMESPACE } from "./node.js";

// genui-i18n — the workspace's localization tooling.
//
//   extract [--check]   rebuild locales/en.json from the source, report the churn
//   status              per-locale translation coverage
//   pseudo              generate a pseudo-locale for testing without translators

/** Every directory holding translatable source, relative to the workspace root. */
const ROOTS = [
  "apps/web/src",
  "apps/authoring/src",
  "apps/tui/src",
  "apps/server/app",
  "packages/shared/src",
  "packages/ui-sdk/src",
  "packages/widgets-lit/src",
  "packages/renderer-terminal/src",
];

function repoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("not inside the genUI workspace");
    dir = parent;
  }
}

const BOLD = "\u001b[1m";
const DIM = "\u001b[2m";
const RED = "\u001b[31m";
const YELLOW = "\u001b[33m";
const GREEN = "\u001b[32m";
const RESET = "\u001b[0m";

function reportDiff(diff: CatalogDiff): void {
  if (diff.added.length === 0 && diff.removed.length === 0) {
    console.log(`${DIM}no change — ${diff.unchanged} messages${RESET}`);
    return;
  }
  console.log(
    `${diff.unchanged} unchanged, ${GREEN}+${diff.added.length}${RESET} new, ${YELLOW}${diff.removed.length}${RESET} no longer in the source`
  );
  for (const key of diff.added) console.log(`  ${GREEN}+${RESET} ${JSON.stringify(key)}`);
  // NOT deleted: en.json is a union, and a key absent from the source may still be
  // in use by a generated dashboard. They are listed so a rename is visible.
  for (const key of diff.removed) console.log(`  ${YELLOW}?${RESET} ${JSON.stringify(key)}`);
  if (diff.added.length > 0 && diff.removed.length > 0) {
    // The whole hazard of English-as-key in one line, at the moment it can be acted on.
    console.log(
      [
        `\n${YELLOW}note${RESET} the key IS the English text, so edited copy shows up as one`,
        "     ? line plus one + line — and every existing translation of the old",
        "     wording is now orphaned. Check the pairs above before handing off.",
      ].join("\n")
    );
  }
}

/**
 * Where a locale's catalogue lives: `locales/<locale>/<namespace>.json`.
 *
 * The locale is the FOLDER and the file name is the namespace, constant across
 * languages (PRD §15, §17) — a translator diffs `de-DE/genui.json` against
 * `en/genui.json`, two files with one name and one shape.
 */
function catalogPath(root: string, locale: string, namespace = DEFAULT_NAMESPACE): string {
  return path.join(root, "locales", locale, `${namespace}.json`);
}

/** Locale folders present, source locale excluded. */
function translatedLocales(root: string): string[] {
  const dir = path.join(root, "locales");
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== SOURCE_LOCALE)
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function cmdExtract(root: string, check: boolean): number {
  const result = extract(
    ROOTS.map((r) => path.join(root, r)),
    root
  );
  const next = toSourceCatalog(result.messages);
  const file = catalogPath(root, SOURCE_LOCALE);
  const existing = readCatalog(file);
  const diff = diffCatalogs(existing, next);

  console.log(
    `${BOLD}Extracted ${result.messages.size} messages${RESET} from ${ROOTS.length} roots`
  );
  reportDiff(diff);

  if (result.malformed.length > 0) {
    console.log(
      `\n${RED}${result.malformed.length} malformed message(s)${RESET} — these render as raw text:`
    );
    for (const m of result.malformed) {
      console.log(`  ${m.at.file}:${m.at.line}  ${JSON.stringify(m.message)}\n    ${m.reason}`);
    }
  }
  if (result.dynamic.length > 0) {
    console.log(
      `\n${YELLOW}${result.dynamic.length} t() call(s) with a non-literal argument${RESET} — these can never be translated:`
    );
    for (const d of result.dynamic) console.log(`  ${d.file}:${d.line}`);
    console.log(`  ${DIM}write t("Hi {name}", { name }) rather than t(\`Hi \${name}\`)${RESET}`);
  }

  if (check) {
    // CI gate: a source string that was never extracted would ship untranslatable,
    // and nobody would find out until the locale file came back short.
    //
    // Asserts only that source strings are PRESENT — not that the file equals them.
    // en.json is the union of this pass and `i18n:extract-content`, which walks the
    // stored dashboards; CI has no dashboards, so treating their keys as stale here
    // would delete every one of them on the next run.
    if (diff.added.length > 0) {
      console.error(
        `\n${RED}${diff.added.length} source string(s) missing from locales/en.json${RESET} — run \`pnpm i18n:extract\` and commit the result.`
      );
      return 1;
    }
    if (result.malformed.length > 0) return 1;
    console.log(`\n${GREEN}every source string is in locales/en.json${RESET}`);
    return 0;
  }

  // Merge rather than replace, for the same reason: the dashboards' strings live in
  // this file too and are not visible from the source.
  const merged: Catalog = { ...existing };
  for (const key of Object.keys(next)) merged[key] = next[key];
  writeCatalog(
    file,
    Object.fromEntries(
      Object.keys(merged)
        .sort()
        .map((k) => [k, merged[k]])
    )
  );
  console.log(`\nwrote ${path.relative(root, file)} (${Object.keys(merged).length} keys)`);
  return result.malformed.length > 0 ? 1 : 0;
}

function cmdStatus(root: string): number {
  const dir = path.join(root, "locales");
  const source = readCatalog(catalogPath(root, SOURCE_LOCALE));
  const total = Object.keys(source).length;
  if (total === 0) {
    console.error(
      `${RED}no locales/${SOURCE_LOCALE}/${DEFAULT_NAMESPACE}.json${RESET} — run \`pnpm i18n:extract\` first.`
    );
    return 1;
  }
  const locales = translatedLocales(root);

  console.log(`${BOLD}${total}${RESET} source messages\n`);
  if (locales.length === 0) {
    console.log(`${DIM}no translated locales yet${RESET}`);
    return 0;
  }
  for (const locale of locales) {
    const report = coverage(source, locale, readCatalog(catalogPath(root, locale)));
    const pct = Math.round((report.translated / total) * 100);
    const colour = pct === 100 ? GREEN : pct >= 80 ? YELLOW : RED;
    const obsolete =
      report.obsolete.length > 0 ? `  ${YELLOW}${report.obsolete.length} obsolete${RESET}` : "";
    console.log(
      `  ${locale.padEnd(8)} ${colour}${String(pct).padStart(3)}%${RESET}  ${report.translated}/${total}${obsolete}`
    );
  }
  return 0;
}

/**
 * A machine-translated stand-in that is obviously not English, still readable, and
 * ~35% longer — long enough to expose layouts that only fit English. Lets anyone
 * exercise the whole locale path before a single real translation exists.
 */
function cmdPseudo(root: string): number {
  const dir = path.join(root, "locales");
  const source = readCatalog(catalogPath(root, SOURCE_LOCALE));
  if (Object.keys(source).length === 0) {
    console.error(
      `${RED}no locales/${SOURCE_LOCALE}/${DEFAULT_NAMESPACE}.json${RESET} — run \`pnpm i18n:extract\` first.`
    );
    return 1;
  }
  const ACCENTS: Record<string, string> = {
    a: "á",
    b: "ƃ",
    c: "ç",
    d: "ð",
    e: "é",
    f: "ƒ",
    g: "ĝ",
    h: "ĥ",
    i: "í",
    j: "ĵ",
    k: "ķ",
    l: "ł",
    m: "ɱ",
    n: "ñ",
    o: "ó",
    p: "þ",
    q: " q",
    r: "ř",
    s: "š",
    t: "ť",
    u: "ú",
    v: "ṽ",
    w: "ŵ",
    x: "ẋ",
    y: "ý",
    z: "ž",
    A: "Á",
    B: "Ɓ",
    C: "Ç",
    D: "Ð",
    E: "É",
    F: "Ƒ",
    G: "Ĝ",
    H: "Ĥ",
    I: "Í",
    J: "Ĵ",
    K: "Ķ",
    L: "Ł",
    M: "Ṁ",
    N: "Ñ",
    O: "Ó",
    P: "Þ",
    Q: "Q",
    R: "Ř",
    S: "Š",
    T: "Ť",
    U: "Ú",
    V: "Ṽ",
    W: "Ŵ",
    X: "Ẋ",
    Y: "Ý",
    Z: "Ž",
  };
  const catalog: Record<string, string> = {};
  for (const key of Object.keys(source)) {
    // Everything inside braces is ICU structure, not prose — accenting an argument
    // name or a plural category would break the message rather than test the layout.
    let out = "";
    let depth = 0;
    for (const ch of key) {
      if (ch === "{") depth++;
      if (depth > 0) {
        out += ch;
        if (ch === "}") depth--;
        continue;
      }
      out += ACCENTS[ch] ?? ch;
    }
    const padding = "·".repeat(Math.max(1, Math.round(key.length * 0.35)));
    catalog[key] = `[${out}${padding}]`;
  }
  const file = catalogPath(root, "en-XA");
  writeCatalog(file, catalog);
  console.log(`wrote ${path.relative(root, file)} (${Object.keys(catalog).length} messages)`);
  console.log(`${DIM}view it with ?locale=en-XA${RESET}`);
  return 0;
}

function main(argv: string[]): number {
  const [command = "extract", ...flags] = argv;
  const root = repoRoot();
  switch (command) {
    case "extract":
      return cmdExtract(root, flags.includes("--check"));
    case "status":
      return cmdStatus(root);
    case "pseudo":
      return cmdPseudo(root);
    default:
      console.error(`unknown command "${command}" — expected extract, status or pseudo`);
      return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
