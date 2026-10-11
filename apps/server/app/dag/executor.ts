// ── Generic topological wave scheduler ───────────────────────────────────────
// The shared spine used by BOTH DAG layers:
//   • the data DAG — the planner's plan steps (tool → reshape) and the Experience providers;
//   • the task DAG — run-workflow walks WorkflowSteps (capability/tool/agent/gate).
// Nodes whose dependencies are all already placed (or fall outside the node set,
// i.e. are treated as satisfied) form each successive wave, so every wave can be
// executed concurrently. A dependency cycle degrades to one final wave rather
// than looping forever — matching the interpreter's long-standing behaviour.

export interface DagNode {
  id: string;
  dependsOn: string[];
}

/** Topologically order nodes into dependency waves. Nodes referencing a
 * dependency outside this set treat it as already satisfied (the caller has
 * pre-selected the relevant closure). Pure and deterministic. */
export function topoWaves<T extends DagNode>(nodes: T[]): T[][] {
  const ids = new Set(nodes.map((n) => n.id));
  const waves: T[][] = [];
  const placed = new Set<string>();
  let remaining = [...nodes];
  while (remaining.length > 0) {
    const wave = remaining.filter((n) => n.dependsOn.every((d) => placed.has(d) || !ids.has(d)));
    if (wave.length === 0) {
      // Dependency cycle — degrade to one final wave rather than looping forever.
      waves.push(remaining);
      break;
    }
    waves.push(wave);
    for (const n of wave) placed.add(n.id);
    remaining = remaining.filter((n) => !placed.has(n.id));
  }
  return waves;
}
