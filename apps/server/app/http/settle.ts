// Event-driven wake for the run-workflow settle loop. runWorkflowSpec must wait
// until an execution completes or parks on a gate, but the start() handle can't
// observe a completion that happens after a child-supervisor resume. Rather than
// busy-poll loadState on a fixed interval (which would add latency to fast
// rerouted flows like remap/repair), the settle loop sleeps until the execution
// emits a terminal/suspend event — fed here from defineConfig's onEvent.

type Listener = () => void;

const listeners = new Map<string, Set<Listener>>();

const WAKE_EVENTS = new Set([
  "EXECUTION_COMPLETED",
  "EXECUTION_FAILED",
  "EXECUTION_CANCELLED",
  "EXECUTION_SUSPENDED",
]);

/** Fed from onEvent: wake any settle waiter on this execution's state change. */
export function notifyExecution(executionId: string, eventType: string): void {
  if (!WAKE_EVENTS.has(eventType)) return;
  const set = listeners.get(executionId);
  if (set === undefined) return;
  for (const l of [...set]) l();
}

/** Resolve on the execution's next terminal/suspend event, or after `timeoutMs`
 * (a safety fallback so a missed event can't hang the caller forever). */
export function waitForExecutionChange(executionId: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let set = listeners.get(executionId);
    if (set === undefined) {
      set = new Set();
      listeners.set(executionId, set);
    }
    const finish = (): void => {
      clearTimeout(timer);
      set?.delete(listener);
      if (set?.size === 0) listeners.delete(executionId);
      resolve();
    };
    const listener: Listener = finish;
    set.add(listener);
    const timer = setTimeout(finish, timeoutMs);
  });
}
