import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assertAllInvariants, scheduleAll } from "../../test/invariants";
import { resolvePath } from "../compose/paths";
import { resolveParams, selectWaves } from "../compose/steps";
import { type ComposePlan, type PlannedComponent, composePlanSchema } from "../compose/validate";
import { normalizePositions, planToIr } from "./plan";

// ── Property tests over the plan space ───────────────────────────────────────
// The golden corpus pins down the plans a model HAS produced. This pins down the
// ones it has not produced yet: fast-check builds schema-valid plans that are as
// hostile as the schema permits — off-grid geometry, deep dependency chains,
// unicode titles, params nested inside arrays inside objects — and asserts the
// SAME invariants the corpus does (test/invariants.ts).
//
// Everything generated here would pass the zod gate, which is the point: zod
// proves a plan is well-FORMED, and these properties prove that well-formed is
// enough for the rest of the pipeline to stay in a describable state.

const TOOLS = [
  "sales.revenue_timeseries",
  "sales.summary",
  "sales.top_products",
  "sales.revenue_by_region",
  "inventory.levels",
  "inventory.timeseries",
];

const DATA_WIDGETS = ["timeseries_chart", "bar_chart", "metric_card", "data_table", "status_card"];

/** Positions spanning the schema's full range — including the off-grid corner
 * (x=11, w=12) that normalizePositions has to clamp. */
const position = fc.record({
  x: fc.integer({ min: 0, max: 11 }),
  y: fc.integer({ min: 0, max: 60 }),
  w: fc.integer({ min: 2, max: 12 }),
  h: fc.integer({ min: 2, max: 10 }),
});

/** A title the way a model writes one: any unicode, up to the schema's ceiling. */
const title = fc.string({ minLength: 1, maxLength: 80 }).filter((s) => s.trim().length > 0);

/** A leaf a plan can put in `params`: literals plus the two token forms that get
 * rewritten at hydrate time. */
const paramLeaf = (deps: string[]) =>
  fc.oneof(
    fc.string({ maxLength: 20 }),
    fc.integer(),
    fc.boolean(),
    fc.constantFrom("$now", "$now-1h", "$now-7d", "$now-30d", "$now-4w"),
    ...(deps.length === 0
      ? []
      : [
          fc
            .tuple(
              fc.constantFrom(...deps),
              fc.array(fc.constantFrom("rows", "items", "buckets", "data", "value"), {
                minLength: 1,
                maxLength: 3,
              }),
              fc.integer({ min: 0, max: 3 })
            )
            .map(([dep, segs, i]) => `{{nodes.${dep}.output.${segs.join(".")}[${i}].sku}}`),
        ])
  );

/** Params nested the way real ones are — a template can sit inside an array
 * inside an object, and every level has to be walked to be resolved. */
const params = (deps: string[]): fc.Arbitrary<Record<string, unknown>> =>
  fc.dictionary(
    fc.constantFrom("from", "to", "granularity", "limit", "skus", "region", "filter"),
    fc.oneof(
      { depthSize: "small" },
      paramLeaf(deps),
      fc.array(paramLeaf(deps), { maxLength: 3 }),
      fc.dictionary(fc.constantFrom("a", "b"), paramLeaf(deps), { maxKeys: 2 })
    ),
    { maxKeys: 5 }
  );

/**
 * A schema-valid plan of `n` components.
 *
 * Ids are positional (`c0`…`cn`) so they are unique by construction — duplicates
 * are their own corpus entry now that the gate rejects them, and generating them
 * here would only re-test that gate.
 *
 * `allowCycles` decides whether a component may depend on a LATER one. Acyclic
 * plans must schedule in true dependency order; cyclic ones only have to not
 * hang, so the two cases are asserted separately rather than blurred together.
 */
const plan = (opts: { allowCycles: boolean }): fc.Arbitrary<ComposePlan> =>
  fc
    .integer({ min: 1, max: 10 })
    .chain((n) =>
      fc.array(fc.constantFrom(...DATA_WIDGETS, "note"), { minLength: n, maxLength: n })
    )
    .chain((types) => {
      const ids = types.map((_, i) => `c${i}`);
      // Dependencies name DATA components only. A dependency on a STATIC one is
      // its own defect — it mints no manifest node, so the template resolves
      // against nothing — and validatePlan's static gate is what rejects it (see
      // the depends-on-static corpus entry). Generating it here would only
      // re-prove that gate while making every manifest-level property below
      // fail for a reason that never reaches the manifest.
      const dataIds = ids.filter((_, i) => types[i] !== "note");
      return fc.record({
        summary: fc.string({ minLength: 1, maxLength: 200 }),
        components: fc.tuple(
          ...ids.map((id, i) => {
            const type = types[i];
            const available = dataIds.filter(
              (d) => d !== id && (opts.allowCycles || Number(d.slice(1)) < i)
            );
            return fc
              .record({
                title,
                role: fc.constantFrom("what" as const, "why" as const),
                position,
                priority: fc.constantFrom("P0" as const, "P1" as const, "P2" as const),
                tool: fc.constantFrom(...TOOLS),
                dependsOn: fc.uniqueArray(
                  available.length === 0 ? fc.constant(null) : fc.constantFrom(...available),
                  { maxLength: Math.min(3, available.length) }
                ),
                text: fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0),
              })
              .chain((c): fc.Arbitrary<PlannedComponent> => {
                const deps = c.dependsOn.filter((d): d is string => d !== null);
                const base = {
                  id,
                  type,
                  title: c.title,
                  role: c.role,
                  position: c.position,
                  priority: c.priority,
                };
                return type === "note"
                  ? fc.constant({ ...base, config: { text: c.text } } as PlannedComponent)
                  : params(deps).map(
                      (p) =>
                        ({
                          ...base,
                          config: {},
                          dataPlan: { tool: c.tool, params: p, dependsOn: deps },
                        }) as PlannedComponent
                    );
              });
          })
        ),
      }) as fc.Arbitrary<ComposePlan>;
    });

const schema = composePlanSchema();
const pinsFor = (p: ComposePlan) =>
  new Map(
    p.components.flatMap((c) => (c.dataPlan === undefined ? [] : [[c.dataPlan.tool, "sha"]]))
  ) as Map<string, string>;

describe("any plan the schema accepts", () => {
  // Guards the generator itself. A drifting arbitrary that stopped producing
  // schema-valid plans would make every property below vacuously true, which is
  // the failure mode property tests are notorious for.
  it("is actually generating plans the gate accepts", () => {
    fc.assert(
      fc.property(plan({ allowCycles: false }), (p) => {
        const parsed = schema.safeParse(p);
        expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
      }),
      { numRuns: 200 }
    );
  });

  it("holds every composition invariant", () => {
    fc.assert(
      fc.property(plan({ allowCycles: false }), (p) => {
        assertAllInvariants(schema.parse(p), { acyclic: true });
      }),
      { numRuns: 300 }
    );
  });

  // Packing that is not idempotent means the layout depends on how many times it
  // was composed — a refine round-trip would then drift a dashboard's geometry
  // with no edit having been made.
  //
  // Compared BY ID, not by index: normalizePositions re-sorts into packing order,
  // so the array order legitimately changes on the first pass. What has to be
  // fixed is where each component ends up.
  it("normalizes positions idempotently", () => {
    fc.assert(
      fc.property(plan({ allowCycles: false }), (p) => {
        const once = normalizePositions(schema.parse(p).components);
        const twice = normalizePositions(once);
        const at = (cs: typeof once) => new Map(cs.map((c) => [c.id, c.position]));
        expect(at(twice)).toEqual(at(once));
      }),
      { numRuns: 200 }
    );
  });

  // Hydration asks for a SUBSET of handles (a viewport, a single refreshed
  // widget). Fetching less than the closure calls a tool with a missing
  // argument; fetching more spends a tool call the viewer did not ask for.
  it("selects exactly the transitive closure of the requested handles", () => {
    fc.assert(
      fc.property(
        plan({ allowCycles: false }),
        fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 4 }),
        (p, picks) => {
          const { manifest } = planToIr(schema.parse(p), "bp", "t", pinsFor(p));
          if (manifest.nodes.length === 0) return;
          const requested = [
            ...new Set(picks.map((i) => manifest.nodes[i % manifest.nodes.length])),
          ];
          const byId = new Map(manifest.nodes.map((n) => [n.id, n]));
          const expected = new Set<string>();
          const walk = (id: string) => {
            if (expected.has(id)) return;
            expected.add(id);
            for (const d of byId.get(id)?.dependsOn ?? []) if (byId.has(d)) walk(d);
          };
          for (const n of requested) walk(n.id);

          const got = selectWaves(
            manifest,
            requested.map((n) => n.outputHandle)
          ).flat();
          expect(new Set(got.map((n) => n.id))).toEqual(expected);
        }
      ),
      { numRuns: 200 }
    );
  });
});

describe("any plan, including a malformed one", () => {
  // The guarantee is termination, not correctness: a cycle is a broken plan, but
  // a scheduler that spins on one takes the whole server down with it.
  it("schedules without hanging even when dependencies cycle", () => {
    fc.assert(
      fc.property(plan({ allowCycles: true }), (p) => {
        const { manifest } = planToIr(schema.parse(p), "bp", "t", pinsFor(p));
        const report = scheduleAll(manifest);
        expect(report.waves.flat().length).toBe(manifest.nodes.length);
      }),
      { numRuns: 300 }
    );
  });
});

describe("resolveParams", () => {
  // __user is what every tool scopes its rows on, so whoever controls it
  // controls the RBAC boundary. Both a plan param and a filter override are
  // attacker-reachable strings landing in the same object.
  it("never lets a plan or an override choose the viewer", () => {
    fc.assert(
      fc.property(
        params([]),
        fc.dictionary(fc.string(), fc.string(), { maxKeys: 4 }),
        fc.string({ minLength: 1 }),
        (p, overrides, viewer) => {
          const node = {
            id: "n",
            componentId: "n",
            componentType: "data_table",
            outputHandle: "OPQ_001",
            tool: "sales.summary",
            params: { ...p, __user: "u_attacker" },
            dependsOn: [],
            expectedSchemaHash: "sha",
            reshape: {},
            priority: "P0" as const,
            filterable: ["__user", ...Object.keys(overrides)],
          };
          const out = resolveParams(node, new Map(), viewer, new Date(), undefined, {
            ...overrides,
            __user: "u_attacker",
          });
          expect(out.__user).toBe(viewer);
        }
      ),
      { numRuns: 200 }
    );
  });
});

describe("resolvePath", () => {
  // The dotted path comes out of a {{nodes.…}} template, which the MODEL wrote,
  // and it is walked over a tool response. Reaching off the data and onto the
  // prototype chain from there yields a function or a shared object where a
  // value was expected — and since JSON.stringify drops a function, the result
  // is a tool call quietly missing an argument.
  it("only ever reads own data, never the prototype chain", () => {
    fc.assert(
      fc.property(
        fc.jsonValue(),
        fc.array(fc.constantFrom("__proto__", "constructor", "prototype", "toString", "a", "0"), {
          minLength: 1,
          maxLength: 3,
        }),
        (data, segments) => {
          const got = resolvePath(data, segments.join("."));
          expect(typeof got).not.toBe("function");
          if (got !== undefined) {
            expect(JSON.parse(JSON.stringify({ v: got }))).toHaveProperty("v");
          }
        }
      ),
      { numRuns: 500 }
    );
  });
});
