import type { EventEnvelope } from "@loom/core";
import { InMemoryProjectionRuntime } from "@loom/projection-runtime";
import type { HydrationState } from "./HydrationController.js";

// ── HydrationProjection ───────────────────────────────────────────────────────
//
// Per-handle hydration state, backed by a loom ProjectionRuntime. Every widget's
// HydrationState is a slice of ONE projection keyed by opaque handle, and a
// per-handle subscriber uses `ProjectionRuntime.subscribeSelector` so a change to
// one handle wakes only that handle's subscriber (memoized on the slice) — the
// other handles' subscribers are never invoked. This replaces the old
// one-signal-per-handle sharding with a single shared, framework-agnostic
// projection that every surface (the Lit canvas, the terminal renderer, …)
// consumes identically.
//
// GenUI's hydration is imperative (`set(handle, state)`), not an event log, so we
// drive the projection with a single synthetic in-memory event type. Nothing here
// is durable or replayed — it is purely the client-side reactive store.

export type ReadableHydration = {
  get(): HydrationState;
  subscribe(listener: (state: HydrationState) => void): () => void;
};

type HydrationMap = Record<string, HydrationState>;

const PROJECTION_ID = "genui.hydration";
const SET_EVENT = "GENUI_HYDRATION_SET";
const IDLE: HydrationState = { status: "idle" };

export class HydrationProjection {
  private readonly runtime = new InMemoryProjectionRuntime();
  private seq = 0;

  constructor(private executionId: string) {
    this.register();
  }

  private register(): void {
    this.runtime.register<HydrationMap>({
      id: PROJECTION_ID,
      initialState: {},
      handlers: {
        [SET_EVENT]: (state, event) => {
          const { handle, next } = event.payload as { handle: string; next: HydrationState };
          // Identity guard: an unchanged slice folds to the same state, so no
          // subscriber (of any handle) is woken.
          if (state[handle] === next) return state;
          return { ...state, [handle]: next };
        },
      },
    });
  }

  get(handle: string): HydrationState {
    const state = this.runtime.getState<HydrationMap>(PROJECTION_ID, this.executionId);
    return state[handle] ?? IDLE;
  }

  set(handle: string, next: HydrationState): void {
    this.runtime.handleEvent(this.envelope({ handle, next }));
  }

  /** Slice-scoped subscription — fires only when THIS handle's state changes. */
  subscribe(handle: string, listener: (state: HydrationState) => void): () => void {
    return this.runtime.subscribeSelector<HydrationMap, HydrationState>(
      PROJECTION_ID,
      this.executionId,
      (s) => s[handle] ?? IDLE,
      listener
    );
  }

  /** A read-only reactive view of one handle — the shape the old per-handle Signal exposed. */
  view(handle: string): ReadableHydration {
    return {
      get: () => this.get(handle),
      subscribe: (listener) => this.subscribe(handle, listener),
    };
  }

  /** Handles that currently hold state (i.e. have been set at least once). */
  handles(): string[] {
    return Object.keys(this.runtime.getState<HydrationMap>(PROJECTION_ID, this.executionId));
  }

  /** Point at a fresh execution context (a different dashboard); drops prior state + subscribers. */
  retarget(executionId: string): void {
    this.runtime.forget(this.executionId);
    this.executionId = executionId;
  }

  private envelope(payload: unknown): EventEnvelope {
    this.seq += 1;
    return {
      id: `genui-hyd-${this.seq}`,
      workflowId: "genui",
      executionId: this.executionId,
      eventType: SET_EVENT,
      sequence: this.seq,
      timestamp: Date.now(),
      payload,
    };
  }
}
