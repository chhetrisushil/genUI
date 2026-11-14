import { agent$ } from "@loomwork/core";
import { AGENT_TOOLS } from "./tools";

// ── data-analyst — a bounded ReAct agent (the "leaf" of the hybrid model) ─────
// Given a question, it iteratively calls the read tools to gather evidence and
// then answers in prose. Runs as ONE durable step inside run-workflow (see
// agents/execute.ts); its tool calls are recorded (AGENT_TOOL_CALL) and bounded
// by maxIterations. Discovered by `loom gen` into agentModules.

export const DataAnalystAgent = agent$({
  id: "data-analyst",
  name: "Data analyst",
  description:
    "Investigates the sales & inventory data by calling read tools iteratively, then answers the question with concrete findings.",
  tools: AGENT_TOOLS,
});
