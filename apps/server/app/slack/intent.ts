// ── What a chat message is asking for ────────────────────────────────────────
//
// The bot's whole input vocabulary, parsed deterministically before any LLM is
// involved. Two reasons it is not itself a model call: "list" must never cost a
// generation, and a misread verb would spend 20 seconds and a dashboard before
// anyone could correct it. Anything that is NOT one of the few explicit verbs is
// treated as intent prose — which is the point of the product, so it is the
// default rather than an error.
//
// Pure: text in, command out.

import { t } from "./i18n";

export type SlackCommand =
  /** Build a new dashboard from this description. */
  | { kind: "generate"; prompt: string }
  /** Change the dashboard this thread is already about. */
  | { kind: "refine"; instruction: string }
  /** Render an already-published dashboard. */
  | { kind: "open"; query: string }
  | { kind: "list" }
  | { kind: "help" };

/**
 * `<@U123>` / `<@U123|name>` — Slack's mention encoding.
 *
 * Deliberately permissive about the id's shape. A mention that survives the
 * strip does not fail loudly: it just stops the text matching `list`, and the
 * fall-through is to GENERATE — so an id format this did not anticipate spends
 * a real dashboard on the word "list". Slack's encoding is `<@…>` and nothing
 * else legitimately looks like it, so match that and not a guess at id syntax.
 */
const MENTION = /<@[^>]+>/g;
/** Slack auto-links URLs as `<url|label>`; keep the label a human typed. */
const LINK = /<(https?:\/\/[^|>]+)(?:\|([^>]*))?>/g;

/** Strip Slack's encodings down to what the person actually typed. */
export function plainText(raw: string): string {
  return raw
    .replace(MENTION, " ")
    .replace(LINK, (_m, url: string, label?: string) => label ?? url)
    .replace(/[ ‘’]/g, (c) => (c === " " ? " " : "'"))
    .replace(/\s+/g, " ")
    .trim();
}

const LIST_WORDS = new Set([
  "list",
  "ls",
  "dashboards",
  "list dashboards",
  "show dashboards",
  "my dashboards",
  "what dashboards do i have",
]);

/**
 * Classify a message.
 *
 * `inThread` — whether this message belongs to a thread that is already about a
 * dashboard. It changes the DEFAULT only: bare prose in such a thread is a
 * refinement of what is already there, which is what "add a bar chart by region"
 * plainly means as a reply, and would be a bizarre thing to answer with a brand
 * new dashboard. The explicit verbs still win, so a thread is never a trap you
 * cannot escape.
 */
export function parseCommand(raw: string, inThread = false): SlackCommand {
  const text = plainText(raw);
  const lower = text.toLowerCase();

  if (text === "" || lower === "help" || lower === "?") return { kind: "help" };
  if (LIST_WORDS.has(lower)) return { kind: "list" };

  const open = /^(?:open|show me|show|render|display)\s+(.{1,200})$/i.exec(text);
  if (open?.[1] !== undefined && !inThread) {
    const query = open[1]
      .replace(/^(?:the|my)\s+/i, "")
      .replace(/\s+dashboard$/i, "")
      .trim();
    if (query !== "") return { kind: "open", query };
  }

  const build =
    /^(?:build|create|generate|make|new)(?:\s+(?:me\s+)?(?:a|an|the)?\s*)?(?:dashboard\s+)?(?:for|of|about|showing|with)?\s*(.{3,})$/i.exec(
      text
    );
  if (build?.[1] !== undefined) return { kind: "generate", prompt: build[1].trim() };

  return inThread ? { kind: "refine", instruction: text } : { kind: "generate", prompt: text };
}

/** Words that carry no signal in a dashboard name. */
const STOPWORDS = new Set(["the", "a", "an", "of", "for", "my", "our", "dashboard", "page"]);

/** Match a user's words against a dashboard title — token subset, case-insensitive. */
export function findDashboard<T extends { token: string; title: string }>(
  dashboards: readonly T[],
  query: string
): T | undefined {
  const q = query.trim().toLowerCase();
  if (q === "") return undefined;
  const exactToken = dashboards.find((d) => d.token.toLowerCase() === q);
  if (exactToken !== undefined) return exactToken;
  const exactTitle = dashboards.find((d) => d.title.toLowerCase() === q);
  if (exactTitle !== undefined) return exactTitle;

  // Drop stopwords, NOT short words: "Q3" is two characters and the whole point
  // of the query, while a length filter would throw it away and leave "board" to
  // match every board there is.
  const words = q.split(/\s+/).filter((w) => w !== "" && !STOPWORDS.has(w));
  if (words.length === 0) return dashboards.find((d) => d.title.toLowerCase().includes(q));

  // Score by the SHARE of the query matched, so a title that answers every word
  // beats one that happens to share a common one. Ties go to the earlier entry,
  // which is the more recently updated.
  let best: { d: T; score: number; tightness: number } | undefined;
  for (const d of dashboards) {
    const title = d.title.toLowerCase();
    const matched = words.filter((w) => title.includes(w)).length;
    if (matched === 0) continue;
    const score = matched / words.length;
    // Tie-break on how much of the TITLE the query accounted for: asked for
    // "inventory", "Inventory Health" is a better answer than "Sales Trends vs
    // Inventory Levels", which merely contains the word.
    const tightness = matched / Math.max(1, title.split(/\s+/).length);
    const better =
      best === undefined ||
      score > best.score ||
      (score === best.score && tightness > best.tightness);
    if (better) best = { d, score, tightness };
  }
  return best?.d;
}

// A function, not a constant: t() has to run after the catalogue is readable. The
// command words (`list`, `open`) stay literal inside the copy because they are what
// the user types, not something to translate.
export const helpText = (): string =>
  [
    t("*I turn a sentence into a live dashboard.*"),
    "",
    t(
      "• Describe what you want to see — _revenue by region for the last 90 days_ — and I'll build it."
    ),
    t("• `list` — the dashboards already published."),
    t("• `open <name>` — render one of them here."),
    t("• Reply in a thread to change that dashboard — _add a table of top products_."),
  ].join("\n");
