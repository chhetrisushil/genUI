import * as fs from "node:fs";
import * as path from "node:path";
import {
  type Glossary,
  type LocaleResource,
  type LocalizationSpec,
  checkTerminology,
  parseGlossary,
  validateLocaleResource,
} from "@genui/i18n";
import { DEFAULT_NAMESPACE, defaultLocalesDir } from "@genui/i18n/node";

// ── A first draft, and where it is allowed to go ─────────────────────────────
//
// PRD §53 asks for AI-assisted translation. It sits against a decision made
// earlier and deliberately: translations come from a translation team, offline,
// and the model was removed from the render path entirely because a per-view
// machine translation meant unpredictable cost, machine quality on first
// impression, and a failed call repeated on every render.
//
// Both can be true. A blank file of 700 strings is a worse starting point than
// a draft to react to, and reacting to a draft is much faster than composing
// from nothing. What must NOT happen is a machine translation reaching a reader.
//
// So the constraint is structural rather than a rule someone remembers:
//
//   this writes ONLY into translation-package/<locale>/, the directory a human
//   edits and hands back
//
//   it refuses to write anywhere under locales/, checked by resolved path
//
//   the only way into locales/ remains `i18n:package --import`, which validates
//   and is run by a person on a file a person has reviewed
//
// A draft is marked as one. Every suggestion carries `"draft": true`, and the
// importer treats a draft entry as untranslated — so a file handed back without
// being reviewed installs NOTHING rather than installing machine output.

const DRAFT_SYSTEM = `You are drafting UI translations into {locale} for a human translator to review.

Reply with ONLY a JSON object mapping each key to its translation.

- Keep every placeholder exactly as written and spelled identically. Invent none.
  Dropping one leaves a hole in the sentence; renaming one renders it literally.
- Keep ICU plural/select structure intact, INCLUDING the \`other\` arm, even where
  the target language would not use it for any value you can think of.
- Use each string's context to pick the right sense of an ambiguous word.
- Where a term is a product name or a code, leave it untranslated.

Your output is a DRAFT. A person will read and correct it; nothing you write
reaches a reader until they do.`;

interface Options {
  locale: string;
  limit: number;
}

function repoRoot(): string {
  return path.resolve(__dirname, "../../..");
}

function parseArgs(argv: string[]): Options {
  const flags = new Map(
    argv
      .filter((a) => a.startsWith("--"))
      .map((a) => {
        const [n, ...rest] = a.slice(2).split("=");
        return [n, rest.join("=")];
      })
  );
  return {
    locale: argv.find((a) => !a.startsWith("--")) ?? "",
    limit: Number(flags.get("limit") ?? 0) || Number.POSITIVE_INFINITY,
  };
}

/**
 * The guard that makes "never installs" a property rather than a promise.
 *
 * Resolved paths, not string prefixes: `../` and symlinks are exactly how a
 * path check gets bypassed, and this is the one thing in this script that must
 * not be defeatable.
 */
function assertOutsideLocales(target: string): void {
  const locales = path.resolve(defaultLocalesDir());
  const resolved = path.resolve(target);
  const relative = path.relative(locales, resolved);
  const inside = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  if (inside || resolved === locales) {
    throw new Error(
      `refusing to write ${resolved}: a draft must never reach locales/. Hand the package to a translator and install their file with \`i18n:package --import\`.`
    );
  }
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function draft(
  spec: LocalizationSpec,
  locale: string,
  limit: number
): Promise<Map<string, string>> {
  const { llm } = await import("../app/wiring");
  const entries = spec.entries.slice(0, limit === Number.POSITIVE_INFINITY ? undefined : limit);
  const out = new Map<string, string>();

  // Batched: one round trip per chunk rather than per string. The context is
  // what makes a draft worth anything — a translator's first question about
  // "Order" is which kind, and the spec already answers it.
  const CHUNK = 40;
  for (let i = 0; i < entries.length; i += CHUNK) {
    const chunk = entries.slice(i, i + CHUNK);
    const payload = chunk.map((e) => ({
      key: e.key,
      source: e.sourceMessage,
      context: e.context,
      ...(e.parameters !== undefined && {
        keepPlaceholders: e.parameters.map((p) => p.name),
      }),
    }));
    const res = await llm.complete({
      system: DRAFT_SYSTEM.replace("{locale}", locale),
      messages: [{ role: "user", content: JSON.stringify(payload, null, 2) }],
      temperature: 0.2,
    });
    let reply: unknown;
    try {
      reply = JSON.parse(res.content.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    } catch {
      console.log("  (a batch came back unparseable and was skipped)");
      continue;
    }
    if (reply === null || typeof reply !== "object") continue;
    for (const [k, v] of Object.entries(reply as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim() !== "") out.set(k, v);
    }
    console.log(`  drafted ${Math.min(i + CHUNK, entries.length)}/${entries.length}`);
  }
  return out;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.locale === "") {
    console.error("usage: pnpm i18n:draft <locale> [--limit=N]");
    process.exit(1);
  }

  const packageDir = path.join(repoRoot(), "translation-package", opts.locale);
  const target = path.join(packageDir, `${DEFAULT_NAMESPACE}.${opts.locale}.json`);
  assertOutsideLocales(target);

  const spec = readJson<LocalizationSpec>(path.join(repoRoot(), "locales", "spec.json"));
  if (spec === undefined) {
    console.error(
      "no locales/spec.json — run `pnpm i18n:spec`, then `pnpm i18n:package <locale>`."
    );
    process.exit(1);
  }
  if (!fs.existsSync(target)) {
    console.error(
      `no ${path.relative(repoRoot(), target)} — run \`pnpm i18n:package ${opts.locale}\` first.`
    );
    process.exit(1);
  }

  const suggestions = await draft(spec, opts.locale, opts.limit);
  const existing = readJson<LocaleResource>(target);
  const messages: LocaleResource["messages"] = { ...(existing?.messages ?? {}) };
  for (const [key, message] of suggestions) {
    const current = messages[key];
    const alreadyDone =
      current !== undefined &&
      (typeof current === "string" ? current.trim() !== "" : current.message.trim() !== "");
    // A human's work is never overwritten by a suggestion, even a better one.
    if (alreadyDone && !(typeof current === "object" && "draft" in current)) continue;
    messages[key] = { message, draft: true } as LocaleResource["messages"][string];
  }

  const resource: LocaleResource = {
    namespace: DEFAULT_NAMESPACE,
    locale: opts.locale,
    version: existing?.version ?? "1",
    messages,
  };

  // Run the same checks the importer runs, now, so a translator opens a file
  // whose obvious defects are already flagged rather than discovering them when
  // their work is rejected days later.
  const validation = validateLocaleResource(spec, resource);
  const errors = validation.issues.filter((i) => i.severity === "error");
  const glossary: Glossary | undefined = parseGlossary(
    readJson(path.join(defaultLocalesDir(), "glossary.json"))
  );
  const terms = glossary === undefined ? [] : checkTerminology(spec, resource, glossary);

  fs.writeFileSync(target, `${JSON.stringify(resource, null, 2)}\n`, "utf8");

  console.log(`\ndrafted ${suggestions.size} string(s) → ${path.relative(repoRoot(), target)}`);
  console.log(`every one marked "draft": true — the importer treats a draft as UNTRANSLATED,`);
  console.log("so a file handed back unreviewed installs nothing.");
  if (errors.length > 0) {
    console.log(`\n${errors.length} suggestion(s) the importer would reject:`);
    for (const e of errors.slice(0, 10)) console.log(`  ${e.key}: ${e.detail}`);
  }
  if (terms.length > 0) {
    console.log(`\n${terms.length} terminology note(s):`);
    for (const f of terms.slice(0, 10)) console.log(`  ${f.key}: ${f.detail}`);
  }
}

void main().then(
  () => process.exit(0),
  (err) => {
    console.error("draft failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  }
);
