import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { parseMessage } from "./format.js";
import type { Catalog } from "./i18n.js";

// Source-of-truth extraction: walk every surface's TypeScript, collect the literal
// first argument of every t(...) call, and write locales/en.json. That file is the
// handoff artifact — the translation team returns <tag>.json with the same keys.
//
// This uses the TypeScript compiler's own parser rather than a regex, because the
// difference between a translatable literal and a variable matters: t(label) can
// never be translated, and shipping it silently would be a hole in the catalogue
// nobody notices until a customer does.

export interface Occurrence {
  file: string;
  line: number;
}

export interface ExtractResult {
  /** Message → where it appears. Sorted by message. */
  messages: Map<string, Occurrence[]>;
  /** t() calls whose first argument was not a literal, so cannot be translated. */
  dynamic: Occurrence[];
  /** Messages that are not valid ICU — a copy bug that would render as raw text. */
  malformed: { message: string; reason: string; at: Occurrence }[];
}

/**
 * Call names treated as translation sites; `x.t(...)` and `x.msg(...)` count too.
 *
 * `msg` is the deferred marker — it extracts the key but leaves translation to
 * whoever renders the value later. See `msg()` in ./i18n.ts.
 */
const TRANSLATE_FNS = new Set(["t", "msg"]);

/**
 * Constructors whose first argument is user-facing copy.
 *
 * `new UserFacingError("page not found")` is thrown deep in the service layer,
 * where no request locale is in scope; the HTTP boundary translates the message on
 * the way out (see routes.ts). Collecting these here is what puts those keys in the
 * catalogue — without it the boundary would look up strings nobody ever translated.
 */
const MESSAGE_CONSTRUCTORS = new Set(["UserFacingError"]);

const SOURCE_EXTENSIONS = [".ts", ".tsx"];
const SKIP_DIRECTORIES = new Set(["node_modules", "dist", ".loom", "coverage", ".git"]);

/**
 * `super("message", ...)` inside a class that extends a message constructor
 * (`class ArchivedCheckpoint extends UserFacingError`): the subclass fixes the copy
 * for every throw, so the literal in its `super` call is the catalogue key.
 */
function isMessageSuper(node: ts.CallExpression): boolean {
  if (node.expression.kind !== ts.SyntaxKind.SuperKeyword) return false;
  for (let p: ts.Node | undefined = node.parent; p !== undefined; p = p.parent) {
    if (ts.isClassLike(p)) {
      const ext = p.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
      const base = ext?.types[0]?.expression;
      const name = base === undefined ? undefined : calleeName(base);
      return name !== undefined && MESSAGE_CONSTRUCTORS.has(name);
    }
  }
  return false;
}

function* walkSources(dir: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // a configured root that does not exist yet is not fatal
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) yield* walkSources(full);
      continue;
    }
    if (!SOURCE_EXTENSIONS.includes(path.extname(entry.name))) continue;
    // Test fixtures deliberately contain throwaway strings; keeping them out of the
    // catalogue is the difference between a reviewable diff and noise.
    if (/\.(test|spec)\.tsx?$/.test(entry.name)) continue;
    yield full;
  }
}

/** The callee name for `t(…)`, `i18n.t(…)`, `this.t(…)`; undefined for anything else. */
function calleeName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

/**
 * The literal text of a translation call's first argument.
 *
 * Accepts a string literal or a template with no substitutions. A template WITH
 * substitutions is reported as dynamic on purpose: `t(\`Hi ${name}\`)` produces a
 * different key per user and can never be translated — it must be written as
 * `t("Hi {name}", { name })`.
 */
function literalArgument(node: ts.CallExpression | ts.NewExpression): string | undefined {
  const first = node.arguments?.[0];
  if (first === undefined) return undefined;
  if (ts.isStringLiteral(first)) return first.text;
  if (ts.isNoSubstitutionTemplateLiteral(first)) return first.text;
  return undefined;
}

export function extractFromSource(
  source: ts.SourceFile,
  relativePath: string,
  result: ExtractResult
): void {
  const record = (node: ts.CallExpression | ts.NewExpression, reportDynamic: boolean): void => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const at: Occurrence = { file: relativePath, line };
    const message = literalArgument(node);
    if (message === undefined) {
      if (reportDynamic) result.dynamic.push(at);
      return;
    }
    if (message === "") return;
    const existing = result.messages.get(message);
    if (existing === undefined) result.messages.set(message, [at]);
    else existing.push(at);
    try {
      parseMessage(message);
    } catch (err) {
      result.malformed.push({
        message,
        reason: err instanceof Error ? err.message : String(err),
        at,
      });
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name !== undefined && TRANSLATE_FNS.has(name)) record(node, true);
      else if (isMessageSuper(node)) record(node, false);
    } else if (ts.isNewExpression(node)) {
      const name = calleeName(node.expression);
      // A non-literal message here is normal (an interpolated detail, a rethrow),
      // so these are not reported as dynamic the way a bare t(x) is.
      if (name !== undefined && MESSAGE_CONSTRUCTORS.has(name)) record(node, false);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

export function extract(roots: string[], repoRoot: string): ExtractResult {
  const result: ExtractResult = { messages: new Map(), dynamic: [], malformed: [] };
  for (const root of roots) {
    for (const file of walkSources(root)) {
      const text = fs.readFileSync(file, "utf8");
      const source = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.ES2022,
        true,
        scriptKind(file)
      );
      extractFromSource(source, path.relative(repoRoot, file), result);
    }
  }
  return result;
}

function scriptKind(file: string): ts.ScriptKind {
  return file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/**
 * The English catalogue: every key mapped to itself.
 *
 * Identity values look redundant, but they are what makes the file usable as a
 * translation source — the team opens `en.json` and overwrites the values. Sorted so
 * the diff between two extractions is readable.
 */
export function toSourceCatalog(messages: Map<string, Occurrence[]>): Catalog {
  const catalog: Catalog = {};
  for (const message of [...messages.keys()].sort()) catalog[message] = message;
  return catalog;
}

export interface CatalogDiff {
  added: string[];
  removed: string[];
  unchanged: number;
}

/**
 * What changed since the last extraction.
 *
 * This matters more here than in a key-based setup: because the English text IS the
 * key, editing a word mints a new key and abandons every translation of the old one.
 * A rename therefore shows up as one `added` plus one `removed`, and someone has to
 * see that before it ships.
 */
export function diffCatalogs(previous: Catalog, next: Catalog): CatalogDiff {
  const before = new Set(Object.keys(previous));
  const after = new Set(Object.keys(next));
  return {
    added: [...after].filter((k) => !before.has(k)).sort(),
    removed: [...before].filter((k) => !after.has(k)).sort(),
    unchanged: [...after].filter((k) => before.has(k)).length,
  };
}

export function readCatalog(file: string): Catalog {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string"
      )
    );
  } catch {
    return {};
  }
}

export function writeCatalog(file: string, catalog: Catalog): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
}

/**
 * Health of a translated locale against the current English source.
 *
 * `obsolete` keys are the cost of English-as-key made visible: they are translations
 * for text that no longer exists in the product.
 */
export interface CoverageReport {
  locale: string;
  translated: number;
  missing: string[];
  obsolete: string[];
}

export function coverage(source: Catalog, locale: string, catalog: Catalog): CoverageReport {
  const keys = Object.keys(source);
  const missing = keys.filter((k) => {
    const v = catalog[k];
    return typeof v !== "string" || v === "";
  });
  return {
    locale,
    translated: keys.length - missing.length,
    missing,
    obsolete: Object.keys(catalog).filter((k) => !(k in source)),
  };
}
