import type {
  A2UIView,
  AgentSurfaceState,
  ChatMessage,
  CheckpointDetail,
  DisplayEditOp,
  ExperienceWire,
  NotificationInfo,
  ServerEvent,
} from "@genui/shared";
import { REPAIR_CHAT } from "@genui/shared";
import type { Operation } from "@loomwork/ui-core";
import { type GenUIClient, WriteTimeoutError } from "./GenUIClient.js";
import { createSignal } from "./signals.js";

// Client-side state for one open dashboard in the studio: the served Experience wire, checkpoint
// history, notifications, and the chat feed.
//
// There is NO legacy layout here (6.3 C1). The studio draws only `wire` (the compiled Blueprint +
// inventory + dashboard fields); the server no longer sends a `layout` compat field (6.3 D1a). A write is
// NOT optimistic: the server folds loom-ui Operations through `interpretAction` + `apply` and
// answers with the recompiled wire, which the canvas lands with `handle.update` (focus and typed
// input survive, loom-ui slice 6a). Applying an Operation locally would need the authoring
// Experience tree, which a compiled Blueprint is not.

/** A chat entry mirrors the durable ChatMessage plus client-only kinds. */
export type ChatEntry = ChatMessage;

/** One A2UI answer panel, keyed by its authoring execution id (stable across
 * re-folds, so the DOM node is reused rather than recreated on each update). */
export interface AgentPanel {
  id: string;
  view: A2UIView;
}

export class DashboardStore {
  /** The served Experience wire; null until loaded or for a legacy-only response. */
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
  /** Tail of the write queue: every server-bound write runs strictly one at a time. */
  private writeQueue: Promise<unknown> = Promise.resolve();
  private pendingWrites = 0;
  /** The head re-read waiting in the write queue (not yet started), joined by later callers. */
  private queuedRead: {
    dashboardId: string;
    ifChanged: boolean;
    promise: Promise<boolean>;
  } | null = null;

  constructor(
    private readonly client: GenUIClient,
    /** The dashboard this store's chat belongs to: a repair card is shown only in the chat of
     * the dashboard it repaired (never another's, never one that names none). */
    readonly dashboardId?: string
  ) {}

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

  /**
   * Land loom-ui Operations on the server and show the recompiled wire it answers with.
   *
   * Calls are SERIALIZED on a promise chain (as are `applyDisplayEdit` and head re-reads): each
   * waits for the previous write to settle before it sends, so every success is shown in order
   * and the last one wins. A refusal throws to its own caller and leaves the wire as the previous
   * success left it; later queued calls still run. A TIMEOUT is an unknown outcome (the server may
   * have applied it): the head is re-read and shown instead.
   */
  async applyOperations(dashboardId: string, ops: Operation[], label: string): Promise<void> {
    if (this.isForeign(dashboardId)) {
      // Not the dashboard this store shows: still write, but never touch what is displayed.
      await this.enqueue(() => this.client.patchLayout(dashboardId, { ops, label }));
      return;
    }
    this.pendingWrites++;
    let res: Awaited<ReturnType<GenUIClient["patchLayout"]>>;
    try {
      res = await this.enqueue(() => this.client.patchLayout(dashboardId, { ops, label }));
    } catch (err) {
      await this.settleFailure(dashboardId, err);
      throw err;
    }
    this.pendingWrites--;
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
   * A deterministic sub-widget display edit (hide/show a column or series). The server answers
   * with no wire, so nothing is shown here: the caller re-reads the head (`reloadHead`) once the
   * edit has landed. Serialized with every other write.
   */
  async applyDisplayEdit(
    dashboardId: string,
    instruction: string,
    op: DisplayEditOp,
    summary: string
  ): Promise<void> {
    const write = () => this.client.deterministicEdit(dashboardId, instruction, op, summary);
    if (this.isForeign(dashboardId)) {
      await this.enqueue(write);
      return;
    }
    this.pendingWrites++;
    try {
      await this.enqueue(write);
    } catch (err) {
      await this.settleFailure(dashboardId, err);
      throw err;
    }
    this.pendingWrites--;
    await this.refreshCheckpoints(dashboardId);
  }

  /**
   * A write TIMED OUT: the server may or may not have applied it, so the wire shown is not
   * trustworthy. Re-fetch the head and show it, if this is still the store's dashboard and nothing
   * newer has been shown meanwhile. If the re-fetch fails the wire stays as it was (a reload shows
   * the server's state; see `GenUIClient.writeTimeoutMs`).
   */
  private async settleTimeout(dashboardId: string): Promise<void> {
    this.pendingWrites--;
    const shownAtTimeout = this.wire.get();
    try {
      // Bounded like the write itself, so a hung GET cannot hold the caller's error back forever.
      const detail = await this.client.getDashboard(dashboardId, {
        timeoutMs: this.client.writeTimeoutMs,
      });
      // Another write (or an external set) displaced what was shown: it reconciles itself.
      if (this.pendingWrites !== 0 || this.wire.get() !== shownAtTimeout) return;
      this.wire.set(wireOfDetail(detail));
    } catch (e) {
      console.warn("write timed out and the head re-fetch failed; keeping the displayed wire", e);
    }
  }

  /** Dispatch a failed write to the timeout reconcile or the (no-op) refusal path. */
  private async settleFailure(dashboardId: string, err: unknown): Promise<void> {
    if (err instanceof WriteTimeoutError) await this.settleTimeout(dashboardId);
    else this.pendingWrites--;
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
   * Re-read the head and show it: the `wire`. For every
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
        // Nothing was shown and nothing is served (a head with no wire): nothing to re-land.
        if (next === null && shown === null) return false;
      }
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
