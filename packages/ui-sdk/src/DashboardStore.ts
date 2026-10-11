import type {
  A2UIView,
  AgentSurfaceState,
  ChatMessage,
  CheckpointDetail,
  ExperienceWire,
  LayoutOp,
  NotificationInfo,
  PublicLayoutSchema,
  ServerEvent,
  UIComponent,
} from "@genui/shared";
import { REPAIR_CHAT } from "@genui/shared";
import type { Operation } from "@loom-ui/core";
import { type GenUIClient, WriteTimeoutError } from "./GenUIClient.js";
import type { HydrationController } from "./HydrationController.js";
import { type Signal, createSignal } from "./signals.js";

// Client-side state for one open dashboard: the layout signal (optimistic for
// visual edits), checkpoint history, notifications, and the chat feed.

/** A chat entry mirrors the durable ChatMessage plus client-only kinds. */
export type ChatEntry = ChatMessage;

/** One A2UI answer panel, keyed by its authoring execution id (stable across
 * re-folds, so the DOM node is reused rather than recreated on each update). */
export interface AgentPanel {
  id: string;
  view: A2UIView;
}

export class DashboardStore {
  readonly layout = createSignal<PublicLayoutSchema | null>(null);
  /** The served Experience wire (Blueprint + inventory + dashboard fields); null until loaded or for a legacy-only response. */
  readonly wire = createSignal<ExperienceWire | null>(null);
  readonly checkpoints = createSignal<CheckpointDetail[]>([]);
  readonly notifications = createSignal<NotificationInfo[]>([]);
  readonly chat = createSignal<ChatEntry[]>([]);
  /** A2UI answer panels the data-analyst authored (agent surface), newest last —
   * rendered alongside the chat feed. Server-authoritative: the full folded
   * surface replaces this on every update (seed + live SSE). */
  readonly agentPanels = createSignal<AgentPanel[]>([]);
  readonly busy = createSignal<boolean>(false);
  /** Non-null while previewing a historical checkpoint (read-only banner). */
  readonly viewingCheckpoint = createSignal<CheckpointDetail | null>(null);
  private chatSeq = 0;
  /** Tail of the layout-write queue: every server-bound layout write runs strictly one at a time. */
  private writeQueue: Promise<unknown> = Promise.resolve();
  private pendingWrites = 0;
  /** The head re-read waiting in the write queue (not yet started), joined by later callers. */
  private queuedRead: {
    dashboardId: string;
    ifChanged: boolean;
    promise: Promise<boolean>;
  } | null = null;
  private confirmed: PublicLayoutSchema | null = null;
  private lastOptimistic: PublicLayoutSchema | null = null;

  constructor(
    private readonly client: GenUIClient,
    /** The legacy hydration controller; optional: a surface hydrating through an Experience wire
     * (the TUI) has none, and nothing in the store reads it. */
    readonly hydration?: HydrationController,
    /** The dashboard this store's chat belongs to: a repair card is shown only in the chat of
     * the dashboard it repaired (never another's, never one that names none). */
    readonly dashboardId?: string
  ) {}

  get currentLayout(): Signal<PublicLayoutSchema | null> {
    return this.layout;
  }

  addChat(entry: Omit<ChatEntry, "id">): void {
    this.chat.update((c) => [...c, { ...entry, id: `m${++this.chatSeq}` }]);
  }

  /** Load the durable conversation (A2UI chat surface) as the chat baseline. */
  seedChat(messages: ChatEntry[]): void {
    this.chat.set([...messages]);
  }

  /** Replace the agent-answer panels from a folded agent surface (the seed load
   * and every live `agent_surface` broadcast carry the whole surface). The record
   * preserves insertion order, so panels render oldest-first like the chat. */
  setAgentSurface(surface: AgentSurfaceState): void {
    const panels = surface.panels ?? {};
    this.agentPanels.set(Object.entries(panels).map(([id, view]) => ({ id, view })));
  }

  /** Append a message pushed live from the server (multi-viewer sync), deduped
   * by id so a reconnect/re-delivery can't double-post. The agent's reply is the
   * terminal signal of a generation: on the ordered SSE stream it strictly
   * follows every generation_progress event, so clearing progress here drops any
   * transient "Thinking…/Composing…" entry that a late progress frame re-added
   * after the initiating surface's own clearProgress() — which races the separate
   * HTTP response and can fire early, leaving the loading text stuck. Doing it
   * here is surface-agnostic: it also clears the entry on passive same-user
   * surfaces (e.g. the TUI) that see the progress stream but never ran refine(). */
  appendServerMessage(message: ChatEntry): void {
    if (message.author === "agent") this.clearProgress();
    this.chat.update((c) => (c.some((m) => m.id === message.id) ? c : [...c, message]));
  }

  replaceProgress(text: string): void {
    this.chat.update((c) => {
      const withoutProgress = c.filter((e) => e.kind !== "progress");
      return [
        ...withoutProgress,
        { id: `m${++this.chatSeq}`, author: "system" as const, kind: "progress" as const, text },
      ];
    });
  }

  clearProgress(): void {
    this.chat.update((c) => c.filter((e) => e.kind !== "progress"));
  }

  /** Apply visual ops optimistically, then reconcile with the server. */
  async applyOps(dashboardId: string, ops: LayoutOp[], label: string): Promise<void> {
    if (this.isForeign(dashboardId)) {
      // Not the dashboard this store shows: still write, but never touch what is displayed.
      await this.enqueue(() => this.client.patchLayout(dashboardId, { ops, label }));
      return;
    }
    const optimistic = this.beginOptimistic(ops);
    let res: Awaited<ReturnType<GenUIClient["patchLayout"]>>;
    try {
      // Serialized with applyOperations: a queued success can never land over a newer write.
      res = await this.enqueue(() => this.client.patchLayout(dashboardId, { ops, label }));
    } catch (err) {
      await this.settleFailure(dashboardId, err);
      throw err;
    }
    this.settleSuccess(res.layout);
    await this.refreshCheckpoints(dashboardId);
  }

  // ── Optimistic bookkeeping ─────────────────────────────────────────────
  // Invariant: once the write queue drains, the displayed layout is the server's. `confirmed` is
  // the last layout the server answered with (or the displayed one when the queue was idle).

  /** A write is in flight or queued; snapshot the server-confirmed layout when the queue was idle. */
  private beginWrite(): void {
    if (this.pendingWrites++ === 0) this.confirmed = this.layout.get();
  }

  /** beginWrite + apply `ops` to the displayed layout; returns the optimistic value (or null). */
  private beginOptimistic(ops: LayoutOp[]): PublicLayoutSchema | null {
    const before = this.layout.get();
    // Apply locally BEFORE counting the write: a throwing apply must not leak the pending count.
    const optimistic = before ? applyOpsLocally(before, ops) : before;
    this.beginWrite();
    if (before) {
      this.layout.set(optimistic);
      this.lastOptimistic = optimistic;
    }
    return optimistic;
  }

  private settleSuccess(serverLayout: PublicLayoutSchema | null | undefined): void {
    this.pendingWrites--;
    // A success whose body lacks a layout must never land `undefined` into the display.
    if (serverLayout === undefined || serverLayout === null) {
      console.warn("layout write succeeded without a layout in the response; keeping the display");
      return;
    }
    this.confirmed = serverLayout;
    this.layout.set(serverLayout);
  }

  /**
   * A write TIMED OUT: the server may or may not have applied it, so the pre-write `confirmed`
   * layout is not trustworthy. Re-fetch the dashboard and show the server's layout, if this is
   * still the store's dashboard and nothing newer has been shown meanwhile. If the re-fetch
   * fails, fall back to the ordinary rollback.
   */
  private async settleTimeout(dashboardId: string, reconcileWire: boolean): Promise<void> {
    this.pendingWrites--;
    const shownAtTimeout = this.layout.get();
    try {
      // Bounded like the write itself, so a hung GET cannot hold the caller's error back forever.
      const detail = await this.client.getDashboard(dashboardId, {
        timeoutMs: this.client.writeTimeoutMs,
      });
      const fresh = detail.layout;
      if (fresh === undefined || fresh === null) throw new Error("re-fetch returned no layout");
      // Another write (or an external set) displaced what was shown: it reconciles itself.
      // Residual: if that later write is then REFUSED, its rollback restores the `confirmed` it
      // snapshotted, which may still be this timed-out write's unreconciled optimistic layout; the
      // next successful write or a reload shows the server's state (see `writeTimeoutMs`).
      if (this.pendingWrites !== 0 || this.layout.get() !== shownAtTimeout) return;
      this.confirmed = fresh;
      this.layout.set(fresh);
      // An Operations write that may have landed moved the head: `wire` must describe the same
      // head as `layout`, exactly as the success path keeps them together.
      if (reconcileWire) this.wire.set(wireOfDetail(detail));
    } catch (e) {
      console.warn("write timed out and the layout re-fetch failed; rolling back", e);
      if (this.pendingWrites === 0 && this.layout.get() === this.lastOptimistic) {
        this.layout.set(this.confirmed);
      }
    }
  }

  /** Dispatch a failed write to the timeout reconcile or the ordinary refusal rollback. */
  private async settleFailure(
    dashboardId: string,
    err: unknown,
    reconcileWire = false
  ): Promise<void> {
    if (err instanceof WriteTimeoutError) await this.settleTimeout(dashboardId, reconcileWire);
    else this.settleRefusal();
  }

  /**
   * A write was refused. While later writes are still queued they will reconcile the layout with
   * the server, so do nothing; the LAST refusal of a drained queue puts back the confirmed layout,
   * but only if the display still holds an optimistic value (never clobber a newer external set).
   */
  private settleRefusal(): void {
    this.pendingWrites--;
    if (this.pendingWrites === 0 && this.layout.get() === this.lastOptimistic) {
      this.layout.set(this.confirmed);
    }
  }

  /** A response for a dashboard this store is not showing must not land over the current state. */
  private isForeign(dashboardId: string): boolean {
    return this.dashboardId !== undefined && dashboardId !== this.dashboardId;
  }

  /** Run `task` after every earlier queued write has settled (success or refusal). */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * Land loom-ui Operations on the server. NOT optimistic: the server folds them through
   * `interpretAction` + `apply` and answers with the recompiled wire, which the canvas lands with
   * `handle.update` (focus and typed input survive, loom-ui slice 6a).
   *
   * Calls are SERIALIZED on a promise chain (as are `applyOps` / `applyDisplayEdit`): each waits
   * for the previous write to settle before it sends, so every success is shown in order and the
   * last one wins. A refusal throws to its own caller and leaves the state as the previous success
   * left it; later queued calls still run.
   */
  async applyOperations(dashboardId: string, ops: Operation[], label: string): Promise<void> {
    if (this.isForeign(dashboardId)) {
      await this.enqueue(() => this.client.patchLayout(dashboardId, { ops, label }));
      return;
    }
    this.beginWrite();
    let res: Awaited<ReturnType<GenUIClient["patchLayout"]>>;
    try {
      res = await this.enqueue(() => this.client.patchLayout(dashboardId, { ops, label }));
    } catch (err) {
      await this.settleFailure(dashboardId, err, true);
      throw err;
    }
    this.settleSuccess(res.layout);
    // A successful response WITHOUT the wire fields is a legacy-only row: `wire` goes to null
    // rather than keep describing the previous head.
    this.wire.set(wireOfDetail(res));
    try {
      await this.refreshCheckpoints(dashboardId);
    } catch (err) {
      // The ops LANDED; only the history list is stale. Don't report the edit as failed.
      console.warn("applyOperations: checkpoint refresh failed after the ops landed", err);
    }
  }

  /**
   * Re-read the head and show it: `layout`, `wire` and the confirmed baseline together. For every
   * write whose response carries no wire (a display edit, a restore) and for a head that moved
   * under another surface (SSE).
   *
   * The GET is QUEUED behind every earlier write, so a read issued before a write settles can never
   * land over that write's newer result. It is not shown when the dashboard is not the store's, or
   * when a later write has queued meanwhile (that write reconciles the display itself), or, with
   * `ifChanged`, when the head is the very Blueprint version already shown. Resolves to whether the
   * display is now at least as fresh as the head (a write landing a newer wire counts); rejects
   * when the GET fails (the caller decides what a stale view means).
   */
  async reloadHead(dashboardId: string, opts?: { ifChanged?: boolean }): Promise<boolean> {
    return this.reloadHeadOnce(dashboardId, opts?.ifChanged === true, true);
  }

  /**
   * One coalesced, queued re-read. At most one read per dashboard waits in the queue: callers that
   * arrive while it has not started join it (a burst of N SSE events costs the in-flight GET plus
   * ONE queued GET, not N). The joined read is `ifChanged` only if every joiner asked for that.
   * `retry`: a read dropped because a write queued behind it is re-issued once after the queue
   * drains, unless a write landed a wire meanwhile (then the display is already fresher).
   */
  private reloadHeadOnce(
    dashboardId: string,
    ifChanged: boolean,
    retry: boolean
  ): Promise<boolean> {
    const slot = this.queuedRead;
    if (slot !== null && slot.dashboardId === dashboardId) {
      slot.ifChanged &&= ifChanged;
      return slot.promise;
    }
    const mine: { dashboardId: string; ifChanged: boolean; promise: Promise<boolean> } = {
      dashboardId,
      ifChanged,
      promise: undefined as unknown as Promise<boolean>,
    };
    mine.promise = (async () => {
      const detail = await this.enqueue(() => {
        // The read starts now: later callers need a fresh one (this GET may predate their event).
        if (this.queuedRead === mine) this.queuedRead = null;
        return this.client.getDashboard(dashboardId, { timeoutMs: this.client.writeTimeoutMs });
      });
      if (this.isForeign(dashboardId)) return false;
      if (this.pendingWrites !== 0) {
        // Superseded: the queued write reconciles the display, but a refused write or one that
        // carries no wire (display edit) would leave this view stale.
        if (!retry) return false;
        const shown = this.wire.get();
        while (this.pendingWrites !== 0) await this.writeQueue;
        if (this.wire.get() !== shown) return true; // a write landed a newer wire
        return this.reloadHeadOnce(dashboardId, mine.ifChanged, false);
      }
      const next = wireOfDetail(detail);
      if (mine.ifChanged) {
        const shown = this.wire.get();
        if (next !== null && next.blueprint.id === shown?.blueprint.id) return false;
        // A legacy head already shown as legacy: nothing to re-land. Deliberate trade-off: if
        // another surface changes a legacy head's LAYOUT, an `ifChanged` (SSE) re-read does not
        // pick it up — narrow, since a legacy row converts to an Experience on its first edit; a
        // non-`ifChanged` re-read (restore, reload) always re-lands.
        if (next === null && shown === null) return false;
      }
      this.confirmed = detail.layout ?? null;
      this.layout.set(detail.layout ?? null);
      this.wire.set(next);
      return true;
    })();
    this.queuedRead = mine;
    return mine.promise;
  }

  async refreshCheckpoints(dashboardId: string): Promise<void> {
    const res = await this.client.listCheckpoints(dashboardId);
    this.checkpoints.set(res.checkpoints);
  }

  /** Apply a deterministic sub-widget display edit (hide/show a column or series):
   * optimistic for an instant projection, then reconcile with the server, which
   * records + broadcasts the chat (so we don't echo it locally). */
  async applyDisplayEdit(
    dashboardId: string,
    instruction: string,
    op: LayoutOp,
    summary: string
  ): Promise<void> {
    if (this.isForeign(dashboardId)) {
      await this.enqueue(() =>
        this.client.deterministicEdit(dashboardId, instruction, op, summary)
      );
      return;
    }
    this.beginOptimistic([op]);
    let res: Awaited<ReturnType<GenUIClient["deterministicEdit"]>>;
    try {
      res = await this.enqueue(() =>
        this.client.deterministicEdit(dashboardId, instruction, op, summary)
      );
    } catch (err) {
      await this.settleFailure(dashboardId, err);
      throw err;
    }
    this.settleSuccess(res.layout);
    await this.refreshCheckpoints(dashboardId);
  }

  /** Notifications already shown in this chat — prevents a live SSE event and
   * the replay-on-open from double-posting the same discovery. */
  private surfacedNotifIds = new Set<string>();

  /** Cap the client-side notification list — the bell only shows recent ones,
   * and the full history lives server-side. */
  private static readonly MAX_NOTIFICATIONS = 100;

  handleServerEvent(event: ServerEvent): void {
    if (event.kind === "notification") {
      // Dedup by id: a notification can arrive both live via SSE and in the
      // GET /notifications load — without this the bell double-counts.
      this.notifications.update((n) =>
        n.some((x) => x.id === event.notification.id)
          ? n
          : [event.notification, ...n].slice(0, DashboardStore.MAX_NOTIFICATIONS)
      );
      this.surfaceNotification(event.notification);
    } else if (event.kind === "generation_progress") {
      this.replaceProgress(event.stage);
    } else if (event.kind === "generation_settled") {
      // The generation ended — drop any progress bubble. On success the agent's
      // reply already cleared it (see appendServerMessage); this covers the
      // failure path, where no reply/checkpoint is broadcast, so passive
      // same-user surfaces would otherwise keep showing "Thinking…".
      this.clearProgress();
    }
  }

  /** Post a notification into the chat as a proactive system card (idempotent). */
  surfaceNotification(n: NotificationInfo): void {
    if (this.surfacedNotifIds.has(n.id)) return;
    this.surfacedNotifIds.add(n.id);
    const p = n.payload as Record<string, unknown>;
    const tool = String(p.tool ?? "");
    if (n.type === "tool_discovered") {
      this.addChat({
        author: "system",
        kind: "tool_discovered",
        text: `🧭 New capability available: ${tool}${p.description ? ` — ${String(p.description)}` : ""}. Ask me to use it, or:`,
        action: {
          label: `Add a ${tool} widget`,
          prompt: `Add a widget using the new ${tool} capability`,
        },
      });
    } else if (n.type === "tool_changed") {
      this.addChat({
        author: "system",
        kind: "tool_changed",
        text: `🔀 The ${tool} capability changed on the backend — I'll auto-repair any widget that used it on next load.`,
      });
    } else if (n.type === "tool_removed") {
      this.addChat({
        author: "system",
        kind: "tool_removed",
        text: `⚠️ The ${tool} capability was removed from the backend.`,
      });
    } else if (n.type === "drift_repaired") {
      // Only in the chat of the dashboard it repaired; the bell still lists every one.
      if (this.dashboardId === undefined || p.dashboardId !== this.dashboardId) return;
      this.addChat({
        author: "system",
        kind: "drift_repaired",
        // No tool names (provider privacy): the developer view has which source it was. A
        // neutral catalogue string — each surface renders it in its reader's language.
        text: REPAIR_CHAT,
      });
    }
  }

  /** Replay recent notifications (e.g. discoveries fired while you were on the
   * home page) into the chat, oldest first, when a dashboard opens. */
  replayNotifications(list: NotificationInfo[]): void {
    for (const n of [...list].reverse()) this.surfaceNotification(n);
  }
}

/** The wire a response carries, or null for a legacy-only one (no Experience yet). */
function wireOfDetail(r: {
  blueprint?: ExperienceWire["blueprint"];
  inventory?: ExperienceWire["inventory"];
  dashboard?: ExperienceWire["dashboard"];
}): ExperienceWire | null {
  return r.blueprint !== undefined && r.inventory !== undefined && r.dashboard !== undefined
    ? { blueprint: r.blueprint, inventory: r.inventory, dashboard: r.dashboard }
    : null;
}

/** Pure local mirror of the server's op semantics for optimistic updates. */
export function applyOpsLocally(layout: PublicLayoutSchema, ops: LayoutOp[]): PublicLayoutSchema {
  let components: UIComponent[] = [...layout.components];
  for (const op of ops) {
    if (op.op === "remove") {
      components = components.filter((c) => c.id !== op.componentId);
      continue;
    }
    components = components.map((c) => {
      if (c.id !== op.componentId) return c;
      if (op.op === "move") return { ...c, position: { ...c.position, x: op.x, y: op.y } };
      if (op.op === "resize") return { ...c, position: { x: op.x, y: op.y, w: op.w, h: op.h } };
      return {
        ...c,
        config: { ...c.config, ...op.config },
        ...(op.title !== undefined && { title: op.title }),
        ...(op.priority !== undefined && { priority: op.priority }),
      };
    });
  }
  return { ...layout, components };
}
