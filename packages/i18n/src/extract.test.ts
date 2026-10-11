import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  type ExtractResult,
  coverage,
  diffCatalogs,
  extractFromSource,
  toSourceCatalog,
} from "./extract.js";

function scan(code: string, file = "src/thing.ts"): ExtractResult {
  const result: ExtractResult = { messages: new Map(), dynamic: [], malformed: [] };
  const source = ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.ES2022,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  extractFromSource(source, file, result);
  return result;
}

const keys = (r: ExtractResult): string[] => [...r.messages.keys()].sort();

describe("extractFromSource", () => {
  it("collects string-literal arguments", () => {
    expect(keys(scan(`t("Generate"); t('Publish');`))).toEqual(["Generate", "Publish"]);
  });

  it("collects templates with no substitutions", () => {
    expect(keys(scan("t(`Nothing yet`);"))).toEqual(["Nothing yet"]);
  });

  it("collects member calls like i18n.t and this.t", () => {
    expect(keys(scan(`i18n.t("A"); this.t("B");`))).toEqual(["A", "B"]);
  });

  it("finds calls nested in templates and JSX", () => {
    const r = scan(
      "const x = html`<h1>${t(\"Title\")}</h1>`;\nconst y = <div title={t('Tip')} />;",
      "src/thing.tsx"
    );
    expect(keys(r)).toEqual(["Tip", "Title"]);
  });

  it("records every occurrence of a repeated message", () => {
    const r = scan(`t("Save");\nt("Save");`);
    expect(r.messages.get("Save")).toEqual([
      { file: "src/thing.ts", line: 1 },
      { file: "src/thing.ts", line: 2 },
    ]);
  });

  it("flags a template with substitutions as dynamic rather than extracting it", () => {
    // This is the failure mode worth catching: it would mint one key per value.
    const r = scan("t(`Hi ${name}`);");
    expect(keys(r)).toEqual([]);
    expect(r.dynamic).toEqual([{ file: "src/thing.ts", line: 1 }]);
  });

  it("flags a variable argument as dynamic", () => {
    const r = scan("t(label);");
    expect(r.dynamic).toHaveLength(1);
  });

  it("ignores unrelated calls, including other single-letter ones", () => {
    expect(keys(scan(`f("no"); tr("no"); translate("no");`))).toEqual([]);
  });

  it("ignores an empty message", () => {
    expect(keys(scan(`t("");`))).toEqual([]);
  });

  it("reports a message that is not valid ICU", () => {
    const r = scan(`t("{n, plural, one {x}}");`);
    expect(r.malformed).toHaveLength(1);
    expect(r.malformed[0].reason).toMatch(/other/);
  });

  it("does not treat ordinary apostrophes as malformed", () => {
    const r = scan(`t("Don't stop"); t("It's {name}'s", { name });`);
    expect(r.malformed).toEqual([]);
  });
});

describe("toSourceCatalog", () => {
  it("maps every key to itself, sorted", () => {
    const r = scan(`t("Zeta"); t("Alpha");`);
    expect(toSourceCatalog(r.messages)).toEqual({ Alpha: "Alpha", Zeta: "Zeta" });
    expect(Object.keys(toSourceCatalog(r.messages))).toEqual(["Alpha", "Zeta"]);
  });
});

describe("diffCatalogs", () => {
  it("reports added, removed and unchanged", () => {
    expect(diffCatalogs({ a: "a", b: "b" }, { b: "b", c: "c" })).toEqual({
      added: ["c"],
      removed: ["a"],
      unchanged: 1,
    });
  });

  it("shows an English copy edit as a removal plus an addition", () => {
    // The cost of English-as-key, and the reason the CLI prints a note about it.
    const diff = diffCatalogs({ "Log in": "Log in" }, { "Sign in": "Sign in" });
    expect(diff).toEqual({ added: ["Sign in"], removed: ["Log in"], unchanged: 0 });
  });
});

describe("coverage", () => {
  const source = { A: "A", B: "B", C: "C" };

  it("counts translated keys and lists the gaps", () => {
    const report = coverage(source, "de", { A: "Ä", B: "" });
    expect(report).toEqual({ locale: "de", translated: 1, missing: ["B", "C"], obsolete: [] });
  });

  it("lists translations for source strings that no longer exist", () => {
    expect(coverage(source, "de", { A: "Ä", Gone: "Weg" }).obsolete).toEqual(["Gone"]);
  });
});

describe("message constructors", () => {
  it("collects the message of a UserFacingError", () => {
    // Thrown where no locale is in scope; the HTTP boundary translates it on the
    // way out, which only works if the key is in the catalogue.
    expect(keys(scan(`throw new UserFacingError("page not found", 404);`))).toEqual([
      "page not found",
    ]);
  });

  it("collects the literal a UserFacingError subclass passes to super()", () => {
    const src = `class Archived extends UserFacingError { constructor() { super("this is archived", 410); } }`;
    expect(keys(scan(src))).toEqual(["this is archived"]);
    // A subclass of anything else is not a message constructor.
    expect(
      keys(scan(`class Other extends Error { constructor() { super("not copy"); } }`))
    ).toEqual([]);
  });

  it("ignores other constructors", () => {
    expect(keys(scan(`throw new Error("internal detail");`))).toEqual([]);
  });

  it("does not report a non-literal message as dynamic", () => {
    // Interpolated detail and rethrows are normal here, unlike a bare t(x).
    const r = scan("throw new UserFacingError(reason, 500);");
    expect(r.dynamic).toEqual([]);
    expect(keys(r)).toEqual([]);
  });
});
