import { describe, expect, it, vi } from "vitest";
import { subscribeMouse } from "./mouse.js";
import type { MouseEvent } from "./mouse.js";

// Drive the parser by emitting raw SGR sequences on process.stdin.
function emit(seq: string): void {
  process.stdin.emit("data", Buffer.from(seq, "latin1"));
}

describe("SGR mouse parsing", () => {
  it("parses a left-button press into 0-based coords", () => {
    const seen: MouseEvent[] = [];
    const off = subscribeMouse((e) => seen.push(e));
    emit("\x1b[<0;10;5M"); // press at col 10, row 5 (1-based)
    off();
    expect(seen).toEqual([{ kind: "down", button: 0, x: 9, y: 4 }]);
  });

  it("distinguishes release (m) from press (M)", () => {
    const seen: MouseEvent[] = [];
    const off = subscribeMouse((e) => seen.push(e));
    emit("\x1b[<0;3;3m");
    off();
    expect(seen[0]!.kind).toBe("up");
  });

  it("parses wheel up (64) and down (65)", () => {
    const seen: MouseEvent[] = [];
    const off = subscribeMouse((e) => seen.push(e));
    emit("\x1b[<64;1;1M");
    emit("\x1b[<65;1;1M");
    off();
    expect(seen.map((e) => e.kind)).toEqual(["wheel", "wheel"]);
    expect(seen.map((e) => e.dir)).toEqual(["up", "down"]);
  });

  it("parses multiple events in one chunk", () => {
    const seen: MouseEvent[] = [];
    const off = subscribeMouse((e) => seen.push(e));
    emit("\x1b[<0;2;2M\x1b[<0;2;2m");
    off();
    expect(seen).toHaveLength(2);
  });

  it("stops delivering after unsubscribe", () => {
    const fn = vi.fn();
    const off = subscribeMouse(fn);
    off();
    emit("\x1b[<0;1;1M");
    expect(fn).not.toHaveBeenCalled();
  });
});
