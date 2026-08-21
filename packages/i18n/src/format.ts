// A small ICU MessageFormat subset — the part a UI actually uses, and no more.
//
// Supported:
//   {name}                             simple interpolation
//   {n, number}  {n, number, percent}  Intl.NumberFormat
//   {d, date, short|medium|long|full}  Intl.DateTimeFormat
//   {d, time, short|medium|long|full}
//   {n, plural, =0 {…} one {…} other {…}}    Intl.PluralRules (cardinal), # = the number
//   {n, selectordinal, one {…} other {…}}    Intl.PluralRules (ordinal)
//   {kind, select, a {…} other {…}}
//
// Plural/select arms nest, so `{n, plural, other {# of {total}}}` works.
//
// Escaping follows ICU's DOUBLE_OPTIONAL mode (the messageformat.js default): an
// apostrophe escapes only when it precedes a brace — `'{'` is a literal brace — and
// `''` is a literal apostrophe. A lone apostrophe (don't, it's) stays literal, which
// is what makes ordinary English prose safe to use verbatim as a key.

export type FormatParams = Record<string, unknown>;

type Node =
  | { kind: "text"; value: string }
  | { kind: "arg"; name: string }
  | { kind: "number"; name: string; style?: string }
  | { kind: "datetime"; name: string; type: "date" | "time"; style?: string }
  | { kind: "select"; name: string; arms: Arm[] }
  | { kind: "plural"; name: string; ordinal: boolean; arms: Arm[] };

interface Arm {
  /** `other`, a plural category (`one`, `few`, …), or an `=N` exact match. */
  key: string;
  exact?: number;
  body: Node[];
}

/** Message text that could not be parsed as ICU. Reported, never thrown at render time. */
export class MessageSyntaxError extends Error {}

// ---------------------------------------------------------------- parsing

class Parser {
  private i = 0;

  constructor(private readonly src: string) {}

  parse(): Node[] {
    const nodes = this.parseBody(false);
    if (this.i < this.src.length) {
      throw new MessageSyntaxError(`unexpected "}" at offset ${this.i} in: ${this.src}`);
    }
    return nodes;
  }

  /** Parse until end of input, or (when `nested`) the closing brace of an arm. */
  private parseBody(nested: boolean): Node[] {
    const nodes: Node[] = [];
    let text = "";
    const flush = (): void => {
      if (text !== "") {
        nodes.push({ kind: "text", value: text });
        text = "";
      }
    };
    while (this.i < this.src.length) {
      const ch = this.src[this.i];
      if (ch === "}") {
        // An unbalanced brace in a source string is a copy bug the extractor should
        // never ship, so say so rather than silently swallowing it.
        if (nested) break;
        throw new MessageSyntaxError(`unbalanced "}" at offset ${this.i} in: ${this.src}`);
      }
      if (ch === "'" && this.isEscape()) {
        text += this.readEscape();
        continue;
      }
      if (ch === "{") {
        flush();
        nodes.push(this.parseArgument());
        continue;
      }
      text += ch;
      this.i++;
    }
    flush();
    return nodes;
  }

  /** An apostrophe starts an escape only before a brace, or when doubled. */
  private isEscape(): boolean {
    const next = this.src[this.i + 1];
    return next === "{" || next === "}" || next === "'";
  }

  private readEscape(): string {
    if (this.src[this.i + 1] === "'") {
      this.i += 2;
      return "'";
    }
    // `'{'` / `'}'` — ICU lets the closing apostrophe be omitted at end of input.
    const brace = this.src[this.i + 1] as string;
    this.i += 2;
    let out = brace;
    while (this.i < this.src.length && this.src[this.i] !== "'") {
      out += this.src[this.i];
      this.i++;
    }
    this.i++; // consume the closing apostrophe (a no-op past the end)
    return out;
  }

  private parseArgument(): Node {
    this.i++; // {
    this.skipSpace();
    const name = this.readName();
    this.skipSpace();
    if (this.src[this.i] === "}") {
      this.i++;
      return { kind: "arg", name };
    }
    this.expect(",");
    this.skipSpace();
    const type = this.readName();
    this.skipSpace();

    if (type === "number" || type === "date" || type === "time") {
      let style: string | undefined;
      if (this.src[this.i] === ",") {
        this.i++;
        this.skipSpace();
        style = this.readStyle();
      }
      this.skipSpace();
      this.expect("}");
      return type === "number"
        ? { kind: "number", name, ...(style !== undefined && { style }) }
        : { kind: "datetime", name, type, ...(style !== undefined && { style }) };
    }

    if (type === "plural" || type === "selectordinal" || type === "select") {
      this.expect(",");
      const arms = this.parseArms();
      this.expect("}");
      if (type === "select") return { kind: "select", name, arms };
      return { kind: "plural", name, ordinal: type === "selectordinal", arms };
    }

    throw new MessageSyntaxError(`unknown argument type "${type}" in: ${this.src}`);
  }

  private parseArms(): Arm[] {
    const arms: Arm[] = [];
    for (;;) {
      this.skipSpace();
      if (this.i >= this.src.length || this.src[this.i] === "}") break;
      const key = this.readArmKey();
      this.skipSpace();
      this.expect("{");
      const body = this.parseBody(true);
      this.expect("}");
      arms.push(key.startsWith("=") ? { key, exact: Number(key.slice(1)), body } : { key, body });
    }
    if (!arms.some((a) => a.key === "other")) {
      throw new MessageSyntaxError(`missing "other" arm in: ${this.src}`);
    }
    return arms;
  }

  private readArmKey(): string {
    const start = this.i;
    while (this.i < this.src.length && /[^\s{}]/.test(this.src[this.i])) this.i++;
    if (this.i === start) {
      throw new MessageSyntaxError(`expected a plural key at offset ${start} in: ${this.src}`);
    }
    return this.src.slice(start, this.i);
  }

  private readName(): string {
    const start = this.i;
    while (this.i < this.src.length && /[\w.-]/.test(this.src[this.i])) this.i++;
    if (this.i === start) {
      throw new MessageSyntaxError(`expected an argument name at offset ${start} in: ${this.src}`);
    }
    return this.src.slice(start, this.i);
  }

  private readStyle(): string {
    const start = this.i;
    while (this.i < this.src.length && this.src[this.i] !== "}") this.i++;
    return this.src.slice(start, this.i).trim();
  }

  private skipSpace(): void {
    while (this.i < this.src.length && /\s/.test(this.src[this.i])) this.i++;
  }

  private expect(ch: string): void {
    if (this.src[this.i] !== ch) {
      throw new MessageSyntaxError(`expected "${ch}" at offset ${this.i} in: ${this.src}`);
    }
    this.i++;
  }
}

// Messages parse once and render many times — every render of every component comes
// through here, so this cache is what keeps t() effectively free after first paint.
const astCache = new Map<string, Node[]>();

/** A placeholder a message expects, and what kind of value it takes. */
export interface MessageParameter {
  name: string;
  type: "string" | "number" | "date" | "time" | "plural" | "selectordinal" | "select";
}

/**
 * The placeholders a message uses, in first-appearance order.
 *
 * This is what a translator needs in order to translate safely — a parameter
 * dropped from a translation renders a sentence with a hole in it, and one
 * INVENTED renders the placeholder literally. Derived from the message rather
 * than declared alongside it, so the two cannot disagree.
 *
 * Returns [] for a message that is not valid ICU; the syntax itself is reported
 * separately (presubmit), and this must not be the thing that throws.
 */
export function messageParameters(message: string): MessageParameter[] {
  let ast: Node[];
  try {
    ast = parseMessage(message);
  } catch {
    return [];
  }
  const found: MessageParameter[] = [];
  const add = (name: string, type: MessageParameter["type"]): void => {
    if (!found.some((p) => p.name === name)) found.push({ name, type });
  };
  const walk = (nodes: Node[]): void => {
    for (const node of nodes) {
      switch (node.kind) {
        case "text":
          break;
        case "arg":
          add(node.name, "string");
          break;
        case "number":
          add(node.name, "number");
          break;
        case "datetime":
          add(node.name, node.type);
          break;
        case "select":
          add(node.name, "select");
          for (const arm of node.arms) walk(arm.body);
          break;
        case "plural":
          add(node.name, node.ordinal ? "selectordinal" : "plural");
          for (const arm of node.arms) walk(arm.body);
          break;
      }
    }
  };
  walk(ast);
  return found;
}

export function parseMessage(message: string): Node[] {
  const hit = astCache.get(message);
  if (hit !== undefined) return hit;
  const ast = new Parser(message).parse();
  astCache.set(message, ast);
  return ast;
}

/** True when `message` has no ICU syntax at all — the overwhelmingly common case. */
export function isPlainMessage(message: string): boolean {
  return !message.includes("{") && !message.includes("}") && !message.includes("'");
}

// ---------------------------------------------------------------- rendering

const NUMBER_STYLES: Record<string, Intl.NumberFormatOptions> = {
  integer: { maximumFractionDigits: 0 },
  percent: { style: "percent" },
  currency: { style: "currency", currency: "USD" },
};

const DATE_STYLES: Record<string, Intl.DateTimeFormatOptions> = {
  short: { dateStyle: "short" },
  medium: { dateStyle: "medium" },
  long: { dateStyle: "long" },
  full: { dateStyle: "full" },
};

const TIME_STYLES: Record<string, Intl.DateTimeFormatOptions> = {
  short: { timeStyle: "short" },
  medium: { timeStyle: "medium" },
  long: { timeStyle: "long" },
  full: { timeStyle: "full" },
};

// Constructing an Intl formatter dominates the cost of formatting, so they are
// shared process-wide, keyed by locale + shape.
const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const pluralRules = new Map<string, Intl.PluralRules>();

function numberFormat(locale: string, style: string | undefined): Intl.NumberFormat {
  const key = `${locale} ${style ?? ""}`;
  let f = numberFormats.get(key);
  if (f === undefined) {
    f = new Intl.NumberFormat(locale, style === undefined ? {} : (NUMBER_STYLES[style] ?? {}));
    numberFormats.set(key, f);
  }
  return f;
}

function dateFormat(
  locale: string,
  type: "date" | "time",
  style: string | undefined
): Intl.DateTimeFormat {
  const key = `${locale} ${type} ${style ?? ""}`;
  let f = dateFormats.get(key);
  if (f === undefined) {
    const table = type === "date" ? DATE_STYLES : TIME_STYLES;
    f = new Intl.DateTimeFormat(locale, table[style ?? "medium"] ?? table.medium);
    dateFormats.set(key, f);
  }
  return f;
}

function pluralRule(locale: string, ordinal: boolean): Intl.PluralRules {
  const key = `${locale} ${ordinal}`;
  let r = pluralRules.get(key);
  if (r === undefined) {
    r = new Intl.PluralRules(locale, { type: ordinal ? "ordinal" : "cardinal" });
    pluralRules.set(key, r);
  }
  return r;
}

const listFormats = new Map<string, Intl.ListFormat>();

/**
 * Join a list the way the locale does.
 *
 * `["EMEA", "APAC", "NA"]` is "EMEA, APAC, and NA" in English and "EMEA, APAC und NA"
 * in German — a hard-coded `", "` quietly ships English punctuation to everyone, and
 * `", "` is far too generic to be a usable catalogue key.
 */
export function formatListWith(
  items: readonly string[],
  locale: string,
  type: "conjunction" | "disjunction" | "unit" = "conjunction"
): string {
  if (items.length < 2) return items[0] ?? "";
  const key = `${locale} ${type}`;
  let f = listFormats.get(key);
  if (f === undefined) {
    try {
      f = new Intl.ListFormat(locale, { style: "long", type });
    } catch {
      return items.join(", "); // no Intl.ListFormat in this engine
    }
    listFormats.set(key, f);
  }
  return f.format(items);
}

const relativeFormats = new Map<string, Intl.RelativeTimeFormat>();

/** Largest unit first; the first threshold the elapsed time clears wins. */
const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

/**
 * "3 minutes ago", "vor 3 Minuten", "hace 3 minutos".
 *
 * Hand-rolled relative time ("3m ago") is one of the easiest things to leave
 * accidentally English, and one of the most visible: it sits on every timestamp.
 * `Intl.RelativeTimeFormat` already knows the wording and the plural rules.
 */
export function formatRelativeWith(
  when: Date | string | number,
  locale: string,
  now: Date = new Date()
): string {
  const then = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(then.getTime())) return "";
  const elapsed = (then.getTime() - now.getTime()) / 1000;
  const magnitude = Math.abs(elapsed);

  let f = relativeFormats.get(locale);
  if (f === undefined) {
    try {
      f = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "long" });
    } catch {
      return then.toISOString();
    }
    relativeFormats.set(locale, f);
  }
  // Under a minute reads better as "now" than "in 0 seconds" / "3 seconds ago".
  if (magnitude < 45) return f.format(0, "second");
  for (const [unit, seconds] of RELATIVE_UNITS) {
    if (magnitude >= seconds) return f.format(Math.round(elapsed / seconds), unit);
  }
  return f.format(0, "second");
}

function toNumber(value: unknown, name: string, message: string): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    throw new MessageSyntaxError(`argument "${name}" is not a number in: ${message}`);
  }
  return n;
}

function render(
  nodes: Node[],
  locale: string,
  params: FormatParams,
  message: string,
  /** The enclosing plural's value, so `#` resolves inside nested arms. */
  poundValue: number | undefined
): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        out +=
          poundValue === undefined
            ? node.value
            : node.value.replace(/#/g, numberFormat(locale, undefined).format(poundValue));
        break;
      case "arg": {
        const v = params[node.name];
        // A missing argument renders as its own placeholder: visibly wrong in the UI,
        // and greppable, rather than a silent "undefined" or an empty gap.
        out += v === undefined || v === null ? `{${node.name}}` : String(v);
        break;
      }
      case "number":
        out += numberFormat(locale, node.style).format(
          toNumber(params[node.name], node.name, message)
        );
        break;
      case "datetime": {
        const raw = params[node.name];
        const d = raw instanceof Date ? raw : new Date(raw as string | number);
        out += Number.isNaN(d.getTime())
          ? `{${node.name}}`
          : dateFormat(locale, node.type, node.style).format(d);
        break;
      }
      case "select": {
        const key = String(params[node.name] ?? "other");
        const arm =
          node.arms.find((a) => a.key === key) ?? node.arms.find((a) => a.key === "other");
        if (arm !== undefined) out += render(arm.body, locale, params, message, poundValue);
        break;
      }
      case "plural": {
        const n = toNumber(params[node.name], node.name, message);
        const category = pluralRule(locale, node.ordinal).select(n);
        const arm =
          node.arms.find((a) => a.exact === n) ??
          node.arms.find((a) => a.key === category) ??
          node.arms.find((a) => a.key === "other");
        if (arm !== undefined) out += render(arm.body, locale, params, message, n);
        break;
      }
    }
  }
  return out;
}

/**
 * Format an ICU message. `locale` drives plural categories and number/date shape.
 *
 * Never throws: a malformed message (or a non-numeric plural argument) falls back to
 * the raw message text. A translator's typo must not blank out a screen — it must
 * look wrong. `onError` receives the failure so callers can surface it in dev.
 */
export function formatMessage(
  message: string,
  locale: string,
  params?: FormatParams,
  onError?: (err: unknown) => void
): string {
  if (isPlainMessage(message)) return message;
  try {
    return render(parseMessage(message), locale, params ?? {}, message, undefined);
  } catch (err) {
    onError?.(err);
    return message;
  }
}
