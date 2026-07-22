// SGR mouse parsing. Ink has no mouse support, so we enable xterm SGR mouse
// reporting (see cli.tsx) and parse the `ESC [ < b ; x ; y (M|m)` sequences off
// stdin ourselves, fanning them out to subscribers. Coordinates are converted to
// 0-based (col, row). Wheel is buttons 64 (up) / 65 (down).

export interface MouseEvent {
  kind: "down" | "up" | "wheel";
  button: number;
  /** 0-based column. */
  x: number;
  /** 0-based row. */
  y: number;
  dir?: "up" | "down";
}

type Handler = (e: MouseEvent) => void;

const handlers = new Set<Handler>();
let attached: ((buf: Buffer) => void) | null = null;

// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC (\x1b) is required to match ANSI SGR mouse-report escape sequences.
const SGR = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

function parse(chunk: Buffer): void {
  const s = chunk.toString("latin1");
  SGR.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SGR.exec(s)) !== null) {
    const button = Number(m[1]);
    const x = Number(m[2]) - 1;
    const y = Number(m[3]) - 1;
    const press = m[4] === "M";
    const e: MouseEvent =
      button >= 64
        ? { kind: "wheel", button, x, y, dir: button === 64 ? "up" : "down" }
        : { kind: press ? "down" : "up", button, x, y };
    for (const h of [...handlers]) h(e);
  }
}

/** Subscribe to parsed mouse events; lazily attaches the stdin listener. */
export function subscribeMouse(handler: Handler): () => void {
  handlers.add(handler);
  if (attached === null) {
    attached = parse;
    process.stdin.on("data", attached);
  }
  return () => {
    handlers.delete(handler);
    if (handlers.size === 0 && attached !== null) {
      process.stdin.off("data", attached);
      attached = null;
    }
  };
}

// xterm control sequences: 1000 = button events, 1006 = SGR extended coords.
export const MOUSE_ENABLE = "\x1b[?1000h\x1b[?1006h";
export const MOUSE_DISABLE = "\x1b[?1006l\x1b[?1000l";
