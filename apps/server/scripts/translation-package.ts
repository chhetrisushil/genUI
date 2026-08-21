import * as fs from "node:fs";
import * as path from "node:path";
import {
  type Glossary,
  type LocaleResource,
  type LocalizationSpec,
  SOURCE_LOCALE,
  checkTerminology,
  parseGlossary,
  stampSourceHashes,
  validateLocaleResource,
} from "@genui/i18n";
import { DEFAULT_NAMESPACE, defaultLocalesDir } from "@genui/i18n/node";

// ── Handing the work out, and taking it back ─────────────────────────────────
//
// PRD §17. Two directions, and the second is the one that matters.
//
// EXPORT assembles what a translator needs into one directory. Nothing here is
// new information — the spec, the source catalogue and the constraints all
// already exist — but they exist in three places a translation team has no
// reason to know about, and "generate the spec, then take en/genui.json, then
// read the README about hashes" is a process that works exactly once.
//
// IMPORT is the half with teeth. Everything upstream validates strings WE wrote:
// the extractor, the key registry, the presubmit gate. A returned file is
// written by someone outside this repository in a tool we do not control, and is
// otherwise merged on trust. It is the last place a defect can still reach
// production, and the defects are specific — a dropped {name}, an invented
// {nombre}, a plural missing the arm the translator's own language never uses.
//
//   pnpm i18n:package de-DE            write translation-package/de-DE/
//   pnpm i18n:package --import=de-DE <file>   validate and install a returned file

interface Options {
  locale: string;
  importFrom?: string;
  outDir: string;
}

function repoRoot(): string {
  return path.resolve(__dirname, "../../..");
}

function parseArgs(argv: string[]): Options {
  const flags = new Map(
    argv
      .filter((a) => a.startsWith("--"))
      .map((a) => {
        const [name, ...rest] = a.slice(2).split("=");
        return [name, rest.join("=")];
      })
  );
  const positional = argv.filter((a) => !a.startsWith("--"));
  const importFrom = flags.get("import");
  return {
    locale: importFrom !== undefined && importFrom !== "" ? importFrom : (positional[0] ?? ""),
    ...(importFrom !== undefined && importFrom !== "" ? { importFrom: positional[0] } : {}),
    outDir: path.join(repoRoot(), "translation-package"),
  };
}

function readSpec(): LocalizationSpec {
  const file = path.join(repoRoot(), "locales", "spec.json");
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as LocalizationSpec;
  } catch {
    console.error(
      "no locales/spec.json — run `pnpm i18n:spec` first (it needs the real database)."
    );
    process.exit(1);
  }
}

function sourceCatalog(): Record<string, string> {
  const file = path.join(defaultLocalesDir(), SOURCE_LOCALE, `${DEFAULT_NAMESPACE}.json`);
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
}

/** §17's package: the spec, the source, and the instructions, in one place. */
function exportPackage(opts: Options): void {
  const spec = readSpec();
  const dir = path.join(opts.outDir, opts.locale);
  fs.mkdirSync(path.join(dir, "source", SOURCE_LOCALE), { recursive: true });

  fs.writeFileSync(
    path.join(dir, `${DEFAULT_NAMESPACE}.l10n.json`),
    `${JSON.stringify(spec, null, 2)}\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "source", SOURCE_LOCALE, `${DEFAULT_NAMESPACE}.json`),
    `${JSON.stringify(sourceCatalog(), null, 2)}\n`,
    "utf8"
  );

  // A starting file rather than an empty one: every key present with a blank
  // value, in the layout the product expects back. A translator filling in
  // blanks cannot mistype a key, and cannot omit one silently.
  const skeleton: LocaleResource = {
    namespace: DEFAULT_NAMESPACE,
    locale: opts.locale,
    version: "1",
    messages: Object.fromEntries(spec.entries.map((e) => [e.key, ""])),
  };
  fs.writeFileSync(
    path.join(dir, `${DEFAULT_NAMESPACE}.${opts.locale}.json`),
    `${JSON.stringify(skeleton, null, 2)}\n`,
    "utf8"
  );

  fs.writeFileSync(path.join(dir, "README.md"), readmeFor(opts.locale, spec), "utf8");
  console.log(`wrote ${path.relative(repoRoot(), dir)}/`);
  console.log(
    `  ${DEFAULT_NAMESPACE}.l10n.json          ${spec.entries.length} entries, with context`
  );
  console.log(`  source/${SOURCE_LOCALE}/${DEFAULT_NAMESPACE}.json     the English`);
  console.log(
    `  ${DEFAULT_NAMESPACE}.${opts.locale}.json${" ".repeat(Math.max(1, 12 - opts.locale.length))}fill this in`
  );
}

function readmeFor(locale: string, spec: LocalizationSpec): string {
  return `# Translating genUI into ${locale}

Fill in \`${DEFAULT_NAMESPACE}.${locale}.json\`. Every key is already there with an
empty value — filling blanks means you cannot mistype a key or omit one silently.

\`${DEFAULT_NAMESPACE}.l10n.json\` has, for each of the ${spec.entries.length} strings:

- **context** — what kind of thing it is ("Widget title — one line, limited width")
- **uiLocation** — where to find it on screen
- **parameters** — placeholders your translation MUST keep, spelled exactly
- **constraints** — how much room there is

## Two rules that are checked mechanically

**Keep every placeholder, and invent none.** \`Hello {name}\` must keep \`{name}\`.
Dropping it leaves a hole in the sentence; renaming it to \`{nombre}\` renders the
literal text "{nombre}" to a reader.

**A plural needs an \`other\` arm**, even if your language does not use it for any
value you can think of. Which categories a language needs is a property of that
language, and the message is also read by code that does not know yours.

Send the file back and we run:

    pnpm i18n:package --import=${locale} ${DEFAULT_NAMESPACE}.${locale}.json

which rejects the two problems above before they can ship, warns about anything
worth a second look, and records which English each translation answered — so
next time we can tell you exactly what changed rather than asking you to
re-check everything.
`;
}

/**
 * Find the file the caller meant.
 *
 * `pnpm --filter` runs this with the cwd set to apps/server, so a path someone
 * typed relative to the repository root — which is where they are standing and
 * what every other command in this README uses — would not resolve. Both are
 * tried, rather than making the caller know which one this script sees.
 */
function resolveInput(given: string): string | undefined {
  for (const candidate of [path.resolve(given), path.resolve(repoRoot(), given)]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** The half with teeth: validate, then install. */
function importResource(opts: Options): void {
  if (opts.importFrom === undefined) {
    console.error("usage: pnpm i18n:package --import=<locale> <file>");
    process.exit(1);
  }
  const spec = readSpec();
  const from = resolveInput(opts.importFrom);
  if (from === undefined) {
    console.error(`no such file: ${opts.importFrom}`);
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(from, "utf8"));
  const resource: LocaleResource =
    raw !== null && typeof raw === "object" && "messages" in raw
      ? (raw as LocaleResource)
      : {
          namespace: DEFAULT_NAMESPACE,
          locale: opts.locale,
          version: "1",
          messages: raw as Record<string, string>,
        };

  const result = validateLocaleResource(spec, { ...resource, locale: opts.locale });
  const errors = result.issues.filter((i) => i.severity === "error");
  const warnings = result.issues.filter((i) => i.severity === "warning");

  // Terminology is a warning class of its own: a synonym is correct language and
  // wrong product, so it is exactly the thing a person should look at and
  // exactly the thing that must not block an import.
  let glossary: Glossary | undefined;
  try {
    glossary = parseGlossary(
      JSON.parse(fs.readFileSync(path.join(defaultLocalesDir(), "glossary.json"), "utf8"))
    );
  } catch {
    glossary = undefined;
  }
  const terms =
    glossary === undefined
      ? []
      : checkTerminology(spec, { ...resource, locale: opts.locale }, glossary);

  console.log(`${opts.locale}: ${result.translated} translated`);
  for (const f of terms) console.log(`  term  ${f.key}: ${f.detail}`);
  for (const w of warnings) console.log(`  warn  ${w.key || "(file)"}: ${w.detail}`);
  for (const e of errors) console.log(`  ERROR ${e.key}: ${e.detail}`);

  if (errors.length > 0) {
    console.error(
      `\nnot installed — ${errors.length} error(s) would break rendering for every reader of ${opts.locale}.`
    );
    process.exit(1);
  }

  // Drafts are DROPPED rather than installed. A draft counts as untranslated
  // everywhere, so one would render as English anyway — but leaving machine text
  // sitting in locales/ makes the guarantee a matter of what reads the file
  // rather than what is in it, and the next person to write a reader would have
  // to know. Nothing unreviewed is written at all.
  const reviewed: LocaleResource["messages"] = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(resource.messages)) {
    if (typeof value !== "string" && value.draft === true) {
      dropped++;
      continue;
    }
    reviewed[key] = value;
  }
  if (dropped > 0) {
    console.log(
      `\n${dropped} unreviewed draft(s) skipped — they are suggestions, not translations.`
    );
  }

  const stamped = stampSourceHashes(spec, {
    ...resource,
    locale: opts.locale,
    messages: reviewed,
  });
  const dest = path.join(defaultLocalesDir(), opts.locale, `${DEFAULT_NAMESPACE}.json`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, `${JSON.stringify(stamped, null, 2)}\n`, "utf8");
  console.log(`\ninstalled → ${path.relative(repoRoot(), dest)}`);
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.locale === "") {
    console.error(
      "usage: pnpm i18n:package <locale>  |  pnpm i18n:package --import=<locale> <file>"
    );
    process.exit(1);
  }
  if (opts.importFrom !== undefined) importResource(opts);
  else exportPackage(opts);
}

main();
