import type { ContentRefTable } from "@loomwork/ui-core";
import { contentRefArgsFrom } from "@loomwork/ui-planner";
import { type ContextRequirements, contextRequirementsOf } from "../mcp/context";
import { capabilitiesFromTools } from "../planner/context";

/** What hydration needs from the registered tools, read from ONE listing. */
export interface ToolFacts {
  toolContext: (name: string) => ContextRequirements | undefined;
  contentRefArgs: ContentRefTable;
}

type ToolList = Parameters<typeof capabilitiesFromTools>[0];

/**
 * Per-tool facts (locale-context needs + the loom-ui U9b content-reference table), memoised for
 * `ttlMs`. A caller takes BOTH facts from one `read()`: two separate reads straddling the memo
 * expiry could list the tools twice and disagree (the context table of one listing, the ref table
 * of another). `now`/`ttlMs` are injectable for tests.
 */
export function createToolFacts(
  list: () => Promise<ToolList>,
  opts: { ttlMs?: number; now?: () => number } = {}
): () => Promise<ToolFacts> {
  const ttl = opts.ttlMs ?? 5_000;
  const clock = opts.now ?? Date.now;
  let memo: { at: number; facts: ToolFacts } | undefined;
  return async () => {
    const now = clock();
    if (memo !== undefined && now - memo.at < ttl) return memo.facts;
    const tools = await list();
    const byName = new Map(
      tools.map((t) => [t.name, contextRequirementsOf(t.inputSchema)] as const)
    );
    memo = {
      at: now,
      facts: {
        toolContext: (name) => byName.get(name),
        contentRefArgs: contentRefArgsFrom(capabilitiesFromTools(tools)),
      },
    };
    return memo.facts;
  };
}
