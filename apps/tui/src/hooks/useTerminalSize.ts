import { useEffect, useState } from "react";
import { useStdout } from "ink";

export interface TermSize {
  cols: number;
  rows: number;
}

// Reactive terminal dimensions. Ink's stdout is a tty; we listen for SIGWINCH via
// the stream's "resize" event and re-read columns/rows so the grid reflows live.
export function useTerminalSize(): TermSize {
  const { stdout } = useStdout();
  const [size, setSize] = useState<TermSize>(() => ({
    cols: stdout.columns ?? 80,
    rows: stdout.rows ?? 24,
  }));

  useEffect(() => {
    const onResize = (): void =>
      setSize({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
    stdout.on("resize", onResize);
    onResize();
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  return size;
}
