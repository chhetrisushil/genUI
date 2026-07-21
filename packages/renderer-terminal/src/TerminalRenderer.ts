import { type PublicLayoutSchema, type UIComponent, groupByView } from "@genui/shared";
import type { HydrationController, HydrationState } from "@genui/ui-sdk";
import { renderShape } from "./renderShape.js";

export interface TerminalRendererOptions {
  layout: PublicLayoutSchema;
  hydration: HydrationController;
  /** Sink for rendered frames. The CLI passes process.stdout.write; tests capture. */
  write: (chunk: string) => void;
  /** Optional pre-paint screen clear (e.g. ANSI home+erase) for a live in-place view. */
  clear?: () => void;
}

// ── TerminalRenderer ──────────────────────────────────────────────────────────
//
// A live terminal surface for a GenUI dashboard, built on the SAME headless SDK as
// the web client. Each widget subscribes to its own opaque handle via
// HydrationController.stateFor(handle).subscribe — which is slice-scoped through
// loom's ProjectionRuntime.subscribeSelector, so when one widget's data resolves,
// ONLY that widget's block is re-rendered (the other blocks are untouched). No
// hand-sharding of per-widget stores: the fine-grained reactivity comes from the
// shared projection.
export class TerminalRenderer {
  private readonly layout: PublicLayoutSchema;
  private readonly hydration: HydrationController;
  private readonly write: (chunk: string) => void;
  private readonly clear?: () => void;
  /** Rendered block per opaque handle, kept in layout order via `order`. */
  private readonly blocks = new Map<string, string>();
  private readonly order: UIComponent[];
  private unsubs: (() => void)[] = [];
  private started = false;

  constructor(opts: TerminalRendererOptions) {
    this.layout = opts.layout;
    this.hydration = opts.hydration;
    this.write = opts.write;
    this.clear = opts.clear;
    this.order = opts.layout.components.filter((c) => c.opaqueHandle !== undefined);
  }

  /** Subscribe every widget slice-scoped, paint the first frame, and kick hydration. */
  start(): void {
    if (this.started) return;
    this.started = true;

    for (const c of this.order) {
      const handle = c.opaqueHandle as string;
      this.blocks.set(handle, renderShape(c, this.hydration.stateFor(handle).get()));
      // Slice-scoped: only THIS handle's changes re-render THIS block.
      this.unsubs.push(
        this.hydration.stateFor(handle).subscribe((state: HydrationState) => {
          this.blocks.set(handle, renderShape(c, state));
          this.paint();
        })
      );
    }

    this.paint();
    for (const c of this.order) {
      this.hydration.request(c.id, c.opaqueHandle as string, "P0");
    }
  }

  stop(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
  }

  /** The current full-screen frame — also returned for tests/snapshots. Groups
   * blocks by view (with a heading per view); a plain single-grid dashboard has
   * no heading, so its output is unchanged. */
  frame(): string {
    const lines: string[] = [`━━ ${this.layout.title} ━━`, ""];
    const groups = groupByView(this.layout);
    const multiView = groups.length > 1 || groups[0].view.kind !== "grid";
    for (const { view, components } of groups) {
      if (components.length === 0) continue;
      if (multiView) lines.push(`── ${view.title ?? view.kind} ──`, "");
      for (const c of components) {
        if (c.opaqueHandle !== undefined) {
          lines.push(this.blocks.get(c.opaqueHandle) ?? "", "");
        } else {
          // Static content widget (no handle): its inline text.
          const text = typeof c.config?.text === "string" ? c.config.text : "";
          lines.push([c.title, text].filter(Boolean).join("\n"), "");
        }
      }
    }
    return lines.join("\n");
  }

  private paint(): void {
    this.clear?.();
    this.write(`${this.frame()}\n`);
  }
}
