import { type IngestIR, heuristicTextToIR } from "@genui/shared";
import { genesis, validateExperience, walk } from "@loomwork/ui-core";
import { seal } from "@loomwork/ui-core/log";
import { describe, expect, it } from "vitest";
import { authoringCatalogFor } from "./catalog";
import { irToRoot } from "./ingest";
import { isValidOrderKey } from "./orderKeys";

const IR: IngestIR = {
  title: "Sales",
  root: {
    kind: "container",
    direction: "grid",
    children: [
      { kind: "slot", label: "Revenue", component: "metric_card", role: "what" },
      {
        kind: "container",
        direction: "row",
        span: 12,
        children: [
          { kind: "slot", label: "Trend over time" },
          { kind: "slot", label: "Breakdown by region", component: "nonsense" },
        ],
      },
    ],
  },
};

const experienceOf = (root: ReturnType<typeof irToRoot>) =>
  seal(
    genesis({
      experienceId: "bp_x",
      intent: { objective: "Sales", source: "user" },
      meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "prompt" },
      root,
    })
  );

describe("irToRoot (ingest output as an Experience root)", () => {
  it("is deterministic and mints ids by pre-order index, as irToBlueprint did", () => {
    const a = irToRoot(IR, { author: "alice" });
    expect(irToRoot(IR, { author: "alice" })).toEqual(a);
    const ids: string[] = [];
    walk(a, (n) => ids.push(n.id));
    expect(ids).toEqual(["root", "n1", "n2", "n3", "n4"]);
  });

  it("builds UNBOUND semantic nodes labelled by the slot, with inferred types", () => {
    const root = irToRoot(IR, { author: "alice" });
    const sem: Array<{
      id: string;
      type: string;
      label?: unknown;
      props: unknown;
      binding?: unknown;
    }> = [];
    walk(root, (n) => {
      if (n.kind === "semantic") sem.push(n);
    });
    expect(sem.map((n) => n.type)).toEqual(["metric_card", "timeseries_chart", "bar_chart"]);
    expect(sem[0]?.label).toEqual({ key: "Revenue", fallback: "Revenue" });
    expect(sem[0]?.props).toEqual({ role: "what" });
    expect(sem.every((n) => n.binding === undefined)).toBe(true);
  });

  it("salts every sibling order key with the author, base-62 and ascending", () => {
    const alice = irToRoot(IR, { author: "alice" });
    const bob = irToRoot(IR, { author: "bob" });
    const keys = (r: ReturnType<typeof irToRoot>): string[] => {
      const out: string[] = [];
      walk(r, (n) => out.push(n.order));
      return out;
    };
    expect(keys(alice)).not.toEqual(keys(bob)); // two authors never mint the same key
    for (const k of keys(alice)) expect(isValidOrderKey(k)).toBe(true);
    const sibs = alice.children.map((c) => c.order);
    expect([...sibs].sort()).toEqual(sibs);
  });

  it("seals into an Experience the authoring catalogue accepts", () => {
    const exp = experienceOf(irToRoot(IR, { author: "alice" }));
    expect(validateExperience(exp, authoringCatalogFor("alice"), "web").ok).toBe(true);
  });

  it("wraps a bare slot root, and handles the heuristic prd path", () => {
    const bare = irToRoot(
      { title: "t", root: { kind: "slot", label: "Orders table" } },
      { author: "a" }
    );
    expect(bare.kind).toBe("container");
    expect(bare.children).toHaveLength(1);
    const heuristic = irToRoot(heuristicTextToIR("# Dashboard\n- Revenue\n- Orders table", "t"), {
      author: "a",
    });
    expect(validateExperience(experienceOf(heuristic), authoringCatalogFor("a"), "web").ok).toBe(
      true
    );
  });
});
