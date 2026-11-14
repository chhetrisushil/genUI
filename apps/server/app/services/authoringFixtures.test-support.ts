import type {
  ContainerNode,
  Experience,
  Operation,
  ProviderSpec,
  SemanticNode,
} from "@loomwork/ui-core";
import { reduceAuthoringOp } from "../flows/apply-authoring-operation/flow";
import { createAuthoringService } from "./authoringBlueprints";
import type { AuthoringStore } from "./authoringStore";
import { InMemoryAuthoringStore } from "./authoringStore.test-support";

/** A semantic node (a metric card by default) at order key `order`. */
export const widget = (
  id: string,
  order: string,
  extra: Partial<SemanticNode> = {}
): SemanticNode => ({
  id,
  order,
  kind: "semantic",
  type: "metric_card",
  typeVersion: "1.0.0",
  span: 6,
  props: {},
  ...extra,
});

export const insert = (parentId: string, node: SemanticNode | ContainerNode): Operation => ({
  type: "insertNode",
  parentId,
  node,
});

/** A QuickJS provider whose script is already in the content store at `address`. */
export const quickJsSpec = (handle: string, address: string): ProviderSpec => ({
  handle,
  executionGraph: [
    {
      stepId: "s1",
      toolName: "orders.list",
      toolVersion: "1.0.0",
      toolSchemaHash: "sha256:pin",
      arguments: {},
      dependsOn: [],
      idempotent: true,
    },
  ],
  reshaping: { engine: "QuickJS", scriptRef: address },
  outputShapeHash: "",
  outputCheck: "contract",
  cachePolicy: { ttlSeconds: 0, scope: "principal" },
});

/** A service over `store` with the pure reducer (no loom app), a fixed clock and counting ids. */
export function testService(store: AuthoringStore = new InMemoryAuthoringStore()) {
  let n = 0;
  const hooks: { beforeReduce?: () => Promise<void> } = {};
  const svc = createAuthoringService({
    store,
    reduce: async (input) => {
      await hooks.beforeReduce?.();
      return reduceAuthoringOp(input);
    },
    now: () => "2026-10-11T00:00:00.000Z",
    newId: (p) => `${p}_t${++n}`,
  });
  return { svc, store, hooks };
}

export const headOf = async (
  svc: ReturnType<typeof testService>["svc"],
  id: string
): Promise<Experience> => (await svc.loadHead(id)).head;
