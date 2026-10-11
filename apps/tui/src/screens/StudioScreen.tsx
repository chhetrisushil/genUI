import { messageOf } from "@genui/i18n";
import type { CheckpointDetail, ExperienceWire } from "@genui/shared";
import {
  type DashboardHydration,
  DashboardStore,
  WriteTimeoutError,
  createDashboardHydration,
  createSignal,
} from "@genui/ui-sdk";
import { Box, Text, useInput } from "ink";
import { useEffect, useMemo, useRef } from "react";
import { type Studio, StudioContext, createStudioUi, useServices, useStudio } from "../context.js";
import { useMouse } from "../hooks/useMouse.js";
import { useSignal } from "../hooks/useSignal.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { t } from "../i18n.js";
import { CanvasGrid } from "../studio/CanvasGrid.js";
import { ChatPanel } from "../studio/ChatPanel.js";
import { HelpOverlay } from "../studio/HelpOverlay.js";
import { HistoryDrawer } from "../studio/HistoryDrawer.js";
import { StatusLine } from "../studio/StatusLine.js";
import { TopBar } from "../studio/TopBar.js";
import { cellsOf } from "../studio/cells.js";
import {
  type Edit,
  cyclePriorityEdit,
  moveEdit,
  removeEdit,
  resizeEdit,
} from "../studio/edit-ops.js";
import { type Rect, computeBands, hitTest, nextFocus } from "../studio/grid.js";
import { wireOf } from "../studio/served.js";
import { cyclePreset } from "../studio/timerange.js";
import { theme } from "../theme.js";

// On-screen offsets used to translate mouse clicks into canvas coordinates. These
// mirror the fixed layout: a 38-col chat panel on the left, a 3-row top bar, and
// the canvas content indented 1 col (its paddingX). A 30-col history rail sits at
// the right edge when open.
const CHAT_WIDTH = 38;
const HISTORY_WIDTH = 30;
const TOPBAR_ROWS = 3;
const CANVAS_X0 = CHAT_WIDTH + 1;

export function StudioScreen({ dashboardId }: { dashboardId: string }): React.ReactElement {
  const services = useServices();
  const { client } = services;

  // One controller + store per open dashboard. Construction is pure (no I/O);
  // the load + SSE wiring lives in the effect below.
  const studio: Studio = useMemo(() => {
    // Hydration is the split controller behind `createDashboardHydration` (Part S): it binds to
    // the served wire, so nothing is requested until the effect below lands one.
    const hydration = createDashboardHydration({
      transport: (req) => client.hydrate(req),
      dashboardId,
    });
    const store = new DashboardStore(client, undefined, dashboardId);
    return {
      dashboardId,
      store,
      hydration,
      historyHydration: createSignal<DashboardHydration | null>(null),
      historyWire: createSignal<ExperienceWire | null>(null),
      ui: createStudioUi(),
    };
  }, [client, dashboardId]);

  const { store, hydration, ui } = studio;

  useEffect(() => {
    let alive = true;
    const load = async (): Promise<void> => {
      try {
        const res = await client.getDashboard(dashboardId);
        if (!alive) return;
        // Restore and fork need edit rights (a fork copies the providers into a dashboard the
        // forker owns); the server refuses a viewer either way — the keys follow suit.
        ui.canEdit.set(res.access === "owner" || res.access === "edit");
        store.layout.set(res.layout ?? null);
        const served = wireOf(res);
        // Seed first-paint data handed over from a generate() hop BEFORE the wire binds, so the
        // first load keeps it on screen.
        const seed = services.seed.get();
        if (seed) {
          hydration.seed(seed);
          services.seed.set(null);
        }
        if (served) {
          ui.focus.set(cellsOf(served.blueprint, served.inventory)[0]?.id ?? null);
          store.wire.set(served);
        }
        await store.refreshCheckpoints(dashboardId);
        const { messages } = await client.getChat(dashboardId);
        if (!alive) return;
        store.seedChat(messages);
        // The TUI reads Experiences only; a row not yet converted has nothing to draw.
        ui.legacy.set(!served);
        if (!served) {
          store.addChat({
            author: "system",
            kind: "error",
            text: t("Not converted — open on the web"),
          });
        }
        if (messages.length === 0) {
          store.addChat({
            author: "agent",
            text: t('Loaded "{title}" — live data, no LLM. Ask me to refine it.', {
              title: res.meta.title,
            }),
          });
        }
        try {
          const { notifications } = await client.listNotifications();
          store.replayNotifications(notifications.filter((n) => !n.read));
          await client.markNotificationsRead();
        } catch {
          /* ignore */
        }
      } catch (err) {
        if (!alive) return;
        store.addChat({
          author: "system",
          kind: "error",
          text: err instanceof Error ? err.message : String(err),
        });
      }
    };
    // Every new head wire (our own edit, a refine, another surface's checkpoint) rebinds the
    // facade: it re-asks only the handles whose revision moved, so data stays on screen.
    const unwire = store.wire.subscribe((w) => {
      if (w) {
        ui.legacy.set(false);
        hydration.load(w);
      }
    });
    void load();

    const unsub = client.onEvent((e) => {
      store.handleServerEvent(e);
      if (e.kind === "chat_message" && e.dashboardId === dashboardId) {
        store.appendServerMessage(e.message);
      }
      // Live dashboard-state sync: a new head checkpoint (another surface or a
      // co-author) — reload the layout + re-hydrate, not just the history list.
      if (e.kind === "checkpoint_created" && e.dashboardId === dashboardId) {
        void (async () => {
          if (store.viewingCheckpoint.get() != null) return; // previewing history
          // Our own refine applies a targeted update; skip its checkpoint echo
          // (an invalidateAll here would re-hydrate the whole dashboard and
          // flicker). The equality check covers the moment the refine lands.
          if (store.busy.get()) return;
          try {
            const res = await client.getDashboard(dashboardId);
            const served = wireOf(res);
            // A moved head rebinds through `store.wire`, which re-asks only the handles whose
            // revision changed — never invalidateAll, whose whole-canvas skeleton flickers a
            // terminal. The sealed version identifies the Experience (the tree and its handles),
            // but the dashboard's own fields (title, time range, filter catalogue) are served
            // BESIDE it and are not inside that hash (`experienceWire` in the server's
            // services/experience.ts), so a head can change them with the version unmoved:
            // follow either.
            const shown = store.wire.get();
            if (
              served &&
              (served.inventory.versionHash !== shown?.inventory.versionHash ||
                JSON.stringify(served.dashboard) !== JSON.stringify(shown?.dashboard))
            ) {
              store.layout.set(res.layout ?? null);
              store.wire.set(served);
            }
            await store.refreshCheckpoints(dashboardId);
          } catch {
            /* transient */
          }
        })();
      }
    });

    return () => {
      alive = false;
      unsub();
      unwire();
      hydration.dispose();
    };
  }, [client, dashboardId, store, hydration, ui, services]);

  return (
    <StudioContext.Provider value={studio}>
      <StudioBody />
    </StudioContext.Provider>
  );
}

// Split so all the reactive reads happen under the provider.
function StudioBody(): React.ReactElement {
  const services = useServices();
  const { client } = services;
  const { dashboardId, store, hydration, ui, historyHydration, historyWire } = useStudio();
  const { cols, rows } = useTerminalSize();

  const layoutSig = useSignal(store.layout);
  const headWire = useSignal(store.wire);
  const viewing = useSignal(store.viewingCheckpoint);
  const chat = useSignal(store.chat);
  const busy = useSignal(store.busy);
  const checkpoints = useSignal(store.checkpoints);
  const mode = useSignal(ui.mode);
  const pane = useSignal(ui.pane);
  const focus = useSignal(ui.focus);
  const canEdit = useSignal(ui.canEdit);
  const refineContext = useSignal(ui.refineContext);
  const historyOpen = useSignal(ui.historyOpen);
  const historySel = useSignal(ui.historySel);
  const selectedRange = useSignal(ui.selectedRange);
  const historyHyd = useSignal(historyHydration);
  const previewWire = useSignal(historyWire);

  // While previewing history the canvas shows THAT checkpoint's Experience, hydrated by its own
  // facade; otherwise the head's.
  const wire = previewWire ?? headWire;
  const activeHydration = historyHyd ?? hydration;
  // Computed once here and handed to the canvas: focus, hit-testing and the grid read the same cells.
  const cells = useMemo(() => (wire ? cellsOf(wire.blueprint, wire.inventory) : []), [wire]);
  const legacy = useSignal(ui.legacy);

  // Widget rectangles (relative to canvas origin), reported by CanvasGrid, for
  // mouse hit-testing. A ref (not state) so updating it never re-renders.
  const rectsRef = useRef<Map<string, Rect>>(new Map());

  // ── Actions (mirror studio-page.ts) ────────────────────────────────────────

  const refine = async (prompt: string): Promise<void> => {
    if (store.busy.get()) return;
    const ctx = ui.refineContext.get();
    ui.refineContext.set(null); // consumed
    store.busy.set(true);
    store.replaceProgress(t("Thinking"));
    // Chat is server-authoritative: the server posts the user's message (with its
    // widget context) + the agent's reply and broadcasts both to every surface,
    // deduped by id. Echoing locally here would double-post (local id ≠ server id).
    try {
      const res = await client.refine(dashboardId, prompt, `req_${Date.now()}`, ctx ?? undefined);
      store.clearProgress();
      store.layout.set(res.layout ?? null);
      // Targeted update: seed fresh data straight to "ready" (no invalidate → no
      // dashboard-wide skeleton flash), then bind the recomposed wire, which re-asks only the
      // handles whose revision moved.
      if (!res.dataUnchanged && res.data) hydration.seed(res.data);
      const served = wireOf(res);
      if (served) store.wire.set(served);
      await store.refreshCheckpoints(dashboardId);
    } catch (err) {
      store.clearProgress();
      store.addChat({
        author: "system",
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      store.busy.set(false);
    }
  };

  // An edit is a set of loom-ui Operations the server folds into the head; the answer is the
  // recompiled wire, which `store.wire` carries back to the canvas. Not optimistic.
  const applyEdit = async (edit: Edit | undefined): Promise<void> => {
    if (!edit) return;
    try {
      await store.applyOperations(dashboardId, edit.ops, edit.label);
    } catch (err) {
      store.addChat({
        author: "system",
        kind: "error",
        text:
          err instanceof WriteTimeoutError
            ? t("Saving took too long — reloaded the latest version")
            : err instanceof Error
              ? err.message
              : String(err),
      });
    }
  };

  // A newer request supersedes an older one still in flight (Enter twice on two entries).
  const previewSeq = useRef(0);
  const viewCheckpoint = async (ckpt: CheckpointDetail | null): Promise<void> => {
    const seq = ++previewSeq.current;
    if (!ckpt) {
      store.viewingCheckpoint.set(null);
      historyWire.set(null);
      historyHydration.get()?.dispose();
      historyHydration.set(null);
      return;
    }
    try {
      // THAT checkpoint's Experience, never the head's; null when it predates Experiences.
      const served = wireOf(await client.getDashboard(dashboardId, { checkpointId: ckpt.id }));
      if (seq !== previewSeq.current) return;
      if (!served) {
        store.addChat({
          author: "system",
          kind: "error",
          text: t("Old version — no preview"),
        });
        return;
      }
      const preview = createDashboardHydration({
        transport: (req) => client.hydrate(req),
        dashboardId,
        checkpointId: ckpt.id,
      });
      preview.load(served);
      historyHydration.get()?.dispose();
      historyHydration.set(preview);
      historyWire.set(served);
      store.viewingCheckpoint.set(ckpt);
    } catch (err) {
      if (seq !== previewSeq.current) return;
      store.addChat({
        author: "system",
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const restore = async (ckpt: CheckpointDetail): Promise<void> => {
    try {
      const res = await client.restoreCheckpoint(dashboardId, ckpt.id);
      await viewCheckpoint(null);
      store.layout.set(res.layout ?? null);
      // The restore answers with the legacy layout only: the new head's wire is a re-read.
      const served = wireOf(await client.getDashboard(dashboardId));
      if (served) store.wire.set(served);
      hydration.invalidateAll();
      await store.refreshCheckpoints(dashboardId);
      store.addChat({
        author: "system",
        text: t("Restored v{seq} as a new checkpoint", { seq: ckpt.seq }),
      });
    } catch (err) {
      store.addChat({
        author: "system",
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const fork = async (ckpt: CheckpointDetail): Promise<void> => {
    try {
      const res = await client.forkCheckpoint(dashboardId, ckpt.id);
      services.navigate({ name: "studio", dashboardId: res.dashboardId });
    } catch (err) {
      store.addChat({
        author: "system",
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // Leave this dashboard and re-open the user picker (RBAC demo lever). Close the
  // SSE stream first so the next user gets a fresh one, and drop any CLI-pending
  // dashboard so we land on the picker → home, not back here.
  const switchUser = (): void => {
    client.closeEvents();
    services.pendingDashboardId = null;
    services.session.set(null);
    services.navigate({ name: "login" });
  };

  // ── Input routing ──────────────────────────────────────────────────────────

  useInput((input, key) => {
    if (key.ctrl && input === "c") return services.exit();

    if (pane === "help") {
      if (input === "?" || key.escape) ui.pane.set("canvas");
      return;
    }
    if (pane === "chat") {
      if (key.escape) ui.pane.set("canvas");
      return; // characters handled by the TextInput
    }
    if (input === "?") return ui.pane.set("help");
    if (input === "q") return services.exit();

    if (pane === "history") {
      const n = checkpoints.length;
      if (key.upArrow) return ui.historySel.set(Math.max(0, historySel - 1));
      if (key.downArrow) return ui.historySel.set(Math.min(n - 1, historySel + 1));
      const sel = checkpoints[historySel];
      const head = checkpoints[n - 1];
      if (key.return && sel) return void viewCheckpoint(sel.id === head?.id ? null : sel);
      if ((input === "R" || input === "r") && sel && canEdit) return void restore(sel);
      if ((input === "F" || input === "f") && sel && canEdit) return void fork(sel);
      if (key.escape) {
        void viewCheckpoint(null);
        ui.pane.set("canvas");
      }
      return;
    }

    // ── Canvas pane ──
    if (input === "b") return services.navigate({ name: "home" }); // back to dashboard list
    if (input === "u") return switchUser();
    if (input === "c") return ui.pane.set("chat");
    if (input === "h") {
      const open = !historyOpen;
      ui.historyOpen.set(open);
      ui.pane.set(open ? "history" : "canvas");
      if (open) ui.historySel.set(Math.max(0, checkpoints.length - 1));
      return;
    }
    if (viewing) {
      // In read-only history preview, only allow leaving.
      if (key.escape) void viewCheckpoint(null);
      return;
    }
    if (key.escape) {
      // Esc leaves edit mode (and clears any pending chat scope).
      if (mode === "edit") ui.mode.set("preview");
      ui.refineContext.set(null);
      return;
    }
    if (input === "e") return ui.mode.set(mode === "edit" ? "preview" : "edit");
    if (input === "r") return hydration.invalidateAll();
    if (input === "t") {
      const next = cyclePreset(ui.selectedRange.get() ?? wire?.dashboard.timeRange);
      ui.selectedRange.set(next);
      hydration.setTimeRange(next);
      return;
    }

    const focused = cells.find((c) => c.id === focus);

    if (mode === "edit" && focused) {
      // A cell outside a grid (a wizard's step, a flex column) has no placement to edit: say so
      // rather than swallow the key.
      const place = (edit: Edit | undefined): void => {
        if (edit) void applyEdit(edit);
        else
          store.addChat({
            author: "system",
            text: t("Can't move this: not in a grid"),
          });
      };
      if (key.shift && key.leftArrow) return place(resizeEdit(focused, "left"));
      if (key.shift && key.rightArrow) return place(resizeEdit(focused, "right"));
      if (key.shift && key.upArrow) return place(resizeEdit(focused, "up"));
      if (key.shift && key.downArrow) return place(resizeEdit(focused, "down"));
      if (key.leftArrow) return place(moveEdit(focused, "left"));
      if (key.rightArrow) return place(moveEdit(focused, "right"));
      if (key.upArrow) return place(moveEdit(focused, "up"));
      if (key.downArrow) return place(moveEdit(focused, "down"));
      if (input === "x" || key.delete) return void applyEdit(removeEdit(focused));
      if (input === "p") return void applyEdit(cyclePriorityEdit(focused));
      return;
    }

    // Preview-mode focus navigation.
    const bands = computeBands(cells);
    if (key.leftArrow) return ui.focus.set(nextFocus(bands, focus, "left"));
    if (key.rightArrow) return ui.focus.set(nextFocus(bands, focus, "right"));
    if (key.upArrow) return ui.focus.set(nextFocus(bands, focus, "up"));
    if (key.downArrow) return ui.focus.set(nextFocus(bands, focus, "down"));
    if (key.tab && key.shift) return ui.focus.set(nextFocus(bands, focus, "prev"));
    if (key.tab) return ui.focus.set(nextFocus(bands, focus, "next"));
    if (key.return && focused) {
      ui.refineContext.set(focused.id);
      ui.pane.set("chat");
    }
  });

  // ── Mouse: wheel to navigate, click to focus a widget / switch pane ─────────
  useMouse((e) => {
    if (pane === "help") return;
    if (e.kind === "wheel") {
      if (pane === "history") {
        const d = e.dir === "down" ? 1 : -1;
        ui.historySel.set(Math.max(0, Math.min(checkpoints.length - 1, historySel + d)));
      } else if (pane === "canvas" && !viewing) {
        ui.focus.set(
          nextFocus(computeBands(cells), ui.focus.get(), e.dir === "down" ? "next" : "prev")
        );
      }
      return;
    }
    if (e.kind !== "down") return;
    // Column bands: chat on the left, history on the right, canvas in the middle.
    if (e.x < CHAT_WIDTH) return ui.pane.set("chat");
    if (historyOpen && e.x >= cols - HISTORY_WIDTH) {
      ui.pane.set("history");
      // Map the click row to a checkpoint (rail lists newest-first under 1 header row).
      const row = e.y - TOPBAR_ROWS - 2;
      if (row >= 0 && row < checkpoints.length) {
        ui.historySel.set(checkpoints.length - 1 - row);
      }
      return;
    }
    ui.pane.set("canvas");
    if (viewing) return;
    const id = hitTest(rectsRef.current, e.x - CANVAS_X0, e.y - TOPBAR_ROWS);
    if (id) {
      ui.focus.set(id);
      // A mouse-clicked widget becomes the chat context (web parity: click to
      // reference it). Keyboard focus alone doesn't — Enter promotes it — but a
      // deliberate click is a selection, so the next chat message scopes to it.
      ui.refineContext.set(id);
    }
  });

  if (pane === "help") return <HelpOverlay />;
  if (!layoutSig) {
    return (
      <Box padding={1}>
        <Text color={theme.dim}>{t("Loading dashboard…")}</Text>
      </Box>
    );
  }

  const contextTitle = refineContext
    ? messageOf(cells.find((c) => c.id === refineContext)?.widget.title ?? "") || null
    : null;
  // Keep the whole frame within the terminal height. Ink full-clears + repaints
  // (a visible flash) on every render once the frame OVERFLOWS the viewport — a
  // refine fires many rapid re-renders (progress events + the chat spinner), so
  // an overflowing frame flickers badly. Sizing the body to the terminal (and
  // capping the outer box height) keeps Ink on its incremental-diff path.
  const bodyRows = Math.max(6, rows - 5);

  return (
    <Box flexDirection="column" height={rows}>
      <TopBar
        title={messageOf(
          viewing ? (headWire?.dashboard.title ?? "") : (wire?.dashboard.title ?? layoutSig.title)
        )}
        mode={mode}
        pane={pane}
        range={selectedRange ?? wire?.dashboard.timeRange}
        viewingSeq={viewing?.seq ?? null}
        busy={busy}
      />
      <Box flexDirection="row">
        <ChatPanel
          entries={chat}
          busy={busy}
          active={pane === "chat"}
          contextTitle={contextTitle}
          maxRows={bodyRows}
          onSubmit={(p) => void refine(p)}
        />
        <Box flexGrow={1} flexDirection="column">
          {wire ? (
            <CanvasGrid
              cells={cells}
              hydration={activeHydration}
              termCols={cols - CHAT_WIDTH - 2 - (historyOpen ? HISTORY_WIDTH + 2 : 0)}
              focusedId={focus}
              refineContextId={refineContext}
              onRects={(r) => {
                rectsRef.current = r;
              }}
            />
          ) : (
            <Box padding={1}>
              <Text color={theme.dim}>
                {legacy ? t("Not converted — open on the web") : t("Loading dashboard…")}
              </Text>
            </Box>
          )}
        </Box>
        {historyOpen ? (
          <HistoryDrawer
            checkpoints={checkpoints}
            selected={historySel}
            viewingId={viewing?.id ?? null}
            active={pane === "history"}
            canEdit={canEdit}
          />
        ) : null}
      </Box>
      <StatusLine pane={pane} mode={mode} viewing={Boolean(viewing)} canEdit={canEdit} />
    </Box>
  );
}
