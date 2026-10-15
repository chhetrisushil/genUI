import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

// ── Fitness guard: relative links in the Markdown docs resolve. ─────────────────────────────────
// Checks README.md, TESTING.md, locales/README.md, docs/**/*.md, apps/**/README.md and
// packages/**/README.md: every `[text](relative/path)` must name a file or directory that exists,
// and a `#fragment` into a Markdown file must match one of its headings (GitHub slug rules).
// http(s), mailto and links that leave the repo (the sibling loom / loom-ui checkouts) are not
// checked; a bare `#fragment` is checked against its own file.
// Links inside fenced code blocks and inline code are examples, not links, and are skipped.

const REPO = path.resolve(__dirname, "../../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".git", ".turbo", ".loom"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** The Markdown files whose links are checked. */
function docFiles(root: string): string[] {
  const rel = (f: string): string => path.relative(root, f).split(path.sep).join("/");
  return walk(root)
    .filter((f) => {
      const r = rel(f);
      if (r === "README.md" || r === "TESTING.md" || r === "locales/README.md") return true;
      if (r.startsWith("docs/") && r.endsWith(".md")) return true;
      return /^(apps|packages)\/.*README\.md$/.test(r);
    })
    .sort();
}

/** GitHub's heading slug: lower-case, drop punctuation except `-`, spaces to `-`. */
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Strip fenced blocks (and, for links, inline code) so examples are not treated as links. */
function prose(markdown: string, stripInline = true): string {
  let inFence = false;
  const kept: string[] = [];
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      kept.push("");
      continue;
    }
    kept.push(inFence ? "" : stripInline ? line.replace(/`[^`]*`/g, "") : line);
  }
  return kept.join("\n");
}

function headings(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const line of prose(markdown, false).split("\n")) {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = slug(m[1] as string);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}

/** `[text](target)` link targets in prose (not images' alt, not code). */
function linkTargets(markdown: string): string[] {
  const out: string[] = [];
  for (const m of prose(markdown).matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g))
    out.push(m[1] as string);
  return out;
}

/** Problems with the links of one file; `exists` / `read` are injectable for the negative cases. */
function brokenLinks(
  file: string,
  markdown: string,
  exists: (p: string) => boolean = fs.existsSync,
  read: (p: string) => string = (p) => fs.readFileSync(p, "utf8")
): string[] {
  const problems: string[] = [];
  for (const target of linkTargets(markdown)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, https:, mailto:
    const [rawPath, fragment] = target.split("#") as [string, string | undefined];
    const resolved = rawPath === "" ? file : path.resolve(path.dirname(file), decodeURI(rawPath));
    // A link out of this repo (the sibling loom / loom-ui checkouts) may legitimately be absent.
    if (path.relative(REPO, resolved).startsWith("..")) continue;
    if (!exists(resolved)) {
      problems.push(`${target}: no such file or directory`);
      continue;
    }
    if (fragment !== undefined && fragment !== "" && resolved.endsWith(".md")) {
      if (!headings(read(resolved)).has(fragment.toLowerCase()))
        problems.push(`${target}: no heading with that anchor in ${path.basename(resolved)}`);
    }
  }
  return problems;
}

describe("relative links in the Markdown docs resolve", () => {
  const files = docFiles(REPO);

  it("covers the expected documents", () => {
    const rel = files.map((f) => path.relative(REPO, f).split(path.sep).join("/"));
    expect(rel).toEqual(
      expect.arrayContaining(["README.md", "TESTING.md", "apps/server/README.md"])
    );
    expect(files.length).toBeGreaterThan(5);
  });

  for (const file of files) {
    it(path.relative(REPO, file).split(path.sep).join("/"), () => {
      expect(brokenLinks(file, fs.readFileSync(file, "utf8"))).toEqual([]);
    });
  }
});

describe("negative cases: the guard fires", () => {
  const fake = path.join(REPO, "README.md");

  it("flags a link to a file that does not exist", () => {
    expect(brokenLinks(fake, "see [x](docs/does-not-exist.md)")).toEqual([
      "docs/does-not-exist.md: no such file or directory",
    ]);
  });

  it("flags an anchor that matches no heading", () => {
    const problems = brokenLinks(
      fake,
      "[a](TESTING.md#no-such-heading) and [b](TESTING.md#the-layers)"
    );
    expect(problems).toEqual([
      "TESTING.md#no-such-heading: no heading with that anchor in TESTING.md",
    ]);
  });

  it("flags a same-file fragment that matches no heading", () => {
    const md = "# Title\n[x](#nope) [y](#title)";
    expect(
      brokenLinks(
        fake,
        md,
        () => true,
        () => md
      )
    ).toEqual(["#nope: no heading with that anchor in README.md"]);
  });

  it("does not check links that leave the repo", () => {
    expect(brokenLinks(fake, "[loom](../loom) [ui](../../nowhere/x.md)")).toEqual([]);
  });

  it("ignores external links, fenced code and inline code", () => {
    const md = "[a](https://example.com/x)\n```\n[b](missing.md)\n```\n`[c](missing.md)`";
    expect(brokenLinks(fake, md)).toEqual([]);
  });

  it("slugs headings like GitHub", () => {
    expect(slug("Ports & databases")).toBe("ports--databases");
    expect([...headings("# A\n# A\n## `Code` here")]).toEqual(["a", "a-1", "code-here"]);
  });
});
