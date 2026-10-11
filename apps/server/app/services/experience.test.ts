import { type ContainerNode, type Experience, type Finding, findNode } from "@loom-ui/core";
import { afterEach, describe, expect, it, vi } from "vitest";

// DB-free: `experienceWire` reads the sealed version through `getVersion`, stubbed here.
vi.mock("../store/experiences", () => ({ getVersion: vi.fn() }));
vi.mock("../store/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/db")>()),
  appDb: { query: vi.fn() },
}));

import { createHash } from "node:crypto";
import { registerUserWidget, unregisterUserWidget } from "../compose/catalogue";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { serverI18n } from "../i18n";
import type { CheckpointRecord } from "../store/dashboards";
import { appDb } from "../store/db";
import { getVersion } from "../store/experiences";
import {
  collectLocalized,
  experienceForCopy,
  experienceWire,
  inventoryOf,
  labelResolver,
  revisionOf,
  withUserRender,
} from "./experience";

const INTENT = { objective: "sales & inventory overview", source: "user" as const };
const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" };

// `artifactsToExperience` never throws; `experience` is undefined iff the ops didn't replay or
// conversion failed outright, and is already sealed when present — never re-seal, and never seal
// undefined. These fixtures are known-good, so an undefined/blocked result is a regression.
function mustConvert(r: { experience: Experience | undefined; findings: Finding[] }): Experience {
  if (r.experience === undefined || blockingFindings(r.findings).length > 0)
    throw new Error(`fixture did not convert: ${JSON.stringify(r.findings)}`);
  return r.experience;
}

/** The production path: what GET serves (`experienceWire`), and whether it compiled cleanly. */
async function serveWire(exp: Experience, ownerId: string) {
  vi.mocked(getVersion).mockResolvedValue(exp);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const wire = await experienceWire(
      {
        id: "ck",
        dashboardId: exp.experienceId,
        seq: 1,
        kind: "generate",
        label: "l",
        layout: { blueprintId: exp.experienceId, title: "t", components: [] },
        manifest: { nodes: [] },
        versionHash: exp.versionHash,
        fields: { title: "t" },
      },
      ownerId,
      "en"
    );
    if (wire === undefined) throw new Error("no wire");
    return { blueprint: wire.blueprint, clean: warn.mock.calls.length === 0 };
  } finally {
    warn.mockRestore();
  }
}

describe("serving an Experience", () => {
  it("compiles for the web with placement and the frame props, and the inventory names no provider", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const exp = mustConvert(
      artifactsToExperience({
        dashboardId: "dash_1",
        ownerId: "alice",
        layout: fx.layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      })
    );
    const c = await serveWire(exp, "alice");
    expect(c.clean).toBe(true);
    const text = JSON.stringify(c.blueprint);
    expect(text).toContain('"kind":"TimeSeries"');
    expect(text).toContain('"role":"what"');
    expect(text).toMatch(/"row":1,"rowSpan":4,"column":1/);
    const inv = inventoryOf(exp);
    expect(inv.versionHash).toBe(exp.versionHash);
    expect(inv.handles.map((h) => h.handle).sort()).toEqual(Object.keys(exp.providers).sort());
    for (const h of inv.handles) expect(h.revision).toMatch(/^[0-9a-f]{64}$/);
    const wire = JSON.stringify({ blueprint: c.blueprint, inventory: inv });
    for (const forbidden of [
      "executionGraph",
      "toolName",
      "scriptRef",
      "toolSchemaHash",
      "sales.",
      "inventory.",
    ])
      expect(wire).not.toContain(forbidden);
  });

  it("resolves labels for the requested locale in one batch", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const exp = mustConvert(
      artifactsToExperience({
        dashboardId: "d",
        ownerId: "alice",
        layout: fx.layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      })
    );
    const en = labelResolver(exp, "en");
    expect(en({ key: "Revenue (30d)", fallback: "Revenue (30d)" })).toBe("Revenue (30d)");
  });

  it("a label naming an Object.prototype member is text, in every locale", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const exp = mustConvert(
      artifactsToExperience({
        dashboardId: "d",
        ownerId: "alice",
        layout: fx.layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      })
    );
    const names = ["constructor", "__proto__", "toString"];
    const extra = names.map((n) => ({ key: n, fallback: n }));
    for (const locale of ["en", "de"]) {
      const resolve = labelResolver(exp, locale, extra);
      for (const n of names) expect(resolve({ key: n, fallback: n })).toBe(n);
      expect(resolve({ key: "constructor", fallback: "Build" })).toBe("Build");
    }
    const catalog = vi
      .spyOn(serverI18n, "catalog")
      .mockReturnValue(JSON.parse('{"__proto__":"Prototyp"}'));
    try {
      expect(labelResolver(exp, "de", extra)({ key: "__proto__", fallback: "__proto__" })).toBe(
        "Prototyp"
      );
    } finally {
      catalog.mockRestore();
    }
  });

  it("injects the owner's render definition into a user component's props without touching the stored tree", async () => {
    const view = { nodes: [{ id: "t", component: "Text", props: { text: "hi" } }] };
    registerUserWidget("dave", {
      type: "gauge",
      canonicalShape: "",
      shape: "",
      goodFor: "",
      defaultSize: { w: 3, h: 2 },
      static: true,
      render: { kind: "declarative", view } as never,
    });
    try {
      const layout = {
        blueprintId: "d_user",
        title: "u",
        components: [
          {
            id: "g1",
            type: "gauge",
            position: { x: 0, y: 0, w: 3, h: 2 },
            priority: "P2" as const,
            config: { a2uiData: { v: 1 } },
          },
        ],
      };
      const exp = mustConvert(
        artifactsToExperience({
          dashboardId: "d_user",
          ownerId: "dave",
          layout,
          manifest: { nodes: [] },
          intent: INTENT,
          meta: META,
        })
      );
      const served = withUserRender(exp, "dave");
      expect(findNode(served.root, "g1")).toMatchObject({ props: { view, data: { v: 1 } } });
      expect(
        (findNode(exp.root, "g1") as { props: Record<string, unknown> }).props.view
      ).toBeUndefined();
      const c = await serveWire(exp, "dave");
      expect(c.clean).toBe(true);
      expect(JSON.stringify(c.blueprint)).toContain('"kind":"A2UIView"');
      // Another owner's catalogue has no gauge: nothing is injected.
      expect(withUserRender(exp, "erin")).toBe(exp);
    } finally {
      unregisterUserWidget("dave", "gauge");
    }
  });

  describe("the wire", () => {
    afterEach(() => vi.restoreAllMocks());

    async function offlinePlan() {
      const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
      const r = artifactsToExperience({
        dashboardId: "dash_w",
        ownerId: "alice",
        layout: fx.layout,
        manifest: fx.manifest,
        intent: INTENT,
        meta: META,
      });
      return { fx, exp: mustConvert(r), fields: r.fields };
    }
    const ckptOf = (
      over: Partial<CheckpointRecord>,
      layout: CheckpointRecord["layout"]
    ): CheckpointRecord => ({
      id: "ck_1",
      dashboardId: "dash_w",
      seq: 1,
      kind: "generate" as CheckpointRecord["kind"],
      label: "l",
      layout,
      manifest: { nodes: [] },
      ...over,
    });

    it("compiles in the viewer's locale: labels and the dashboard title share one translation batch", async () => {
      const { fx, exp, fields } = await offlinePlan();
      const catalog = vi.spyOn(serverI18n, "catalog").mockReturnValue({
        "Revenue (30d)": "Umsatz (30T)",
        [String(fx.layout.title)]: "Übersicht",
      });
      vi.mocked(getVersion).mockResolvedValue(exp);
      const wire = await experienceWire(
        ckptOf({ versionHash: exp.versionHash, fields }, fx.layout),
        "alice",
        "de"
      );
      expect(catalog).toHaveBeenCalledTimes(1);
      expect(wire?.dashboard.title).toBe("Übersicht");
      const text = JSON.stringify(wire?.blueprint);
      expect(text).toContain("Umsatz (30T)");
      expect(text).not.toContain('"Revenue (30d)"');
      // The stored Experience is canonically English: the locale is a compile input only.
      expect(JSON.stringify(exp.root)).toContain("Revenue (30d)");
      expect(collectLocalized(exp).some((l) => l.fallback === "Revenue (30d)")).toBe(true);
    });

    it("carries the dashboard fields beside the blueprint and never a provider", async () => {
      const { fx, exp, fields } = await offlinePlan();
      vi.mocked(getVersion).mockResolvedValue(exp);
      const wire = (await experienceWire(
        ckptOf({ versionHash: exp.versionHash, fields }, fx.layout),
        "alice",
        "en"
      ))!;
      expect(Object.keys(wire).sort()).toEqual(["blueprint", "dashboard", "inventory"]);
      const { title: _t, ...rest } = fields;
      expect(wire.dashboard).toEqual({ title: String(fx.layout.title), ...rest });
      expect(wire.inventory.versionHash).toBe(exp.versionHash);
      const text = JSON.stringify(wire);
      for (const forbidden of [
        "executionGraph",
        "toolName",
        "scriptRef",
        "toolSchemaHash",
        "providers",
        "sales.",
        "inventory.",
        // The generate prompt (intent.objective) is the experience's own compose request,
        // inside its content hash — private to whoever composed it, never a viewer's business.
        // A viewer's own dashboard title (below) is what leaves the server instead.
        INTENT.objective,
        // A node template in a filter's value names a node and a field path (spec §3.3).
        "{{nodes.",
      ])
        expect(text).not.toContain(forbidden);
    });

    it("drops a stored filter whose value is a node template from the served dashboard fields", async () => {
      const { fx, exp, fields } = await offlinePlan();
      vi.mocked(getVersion).mockResolvedValue(exp);
      const leaked = {
        name: "skus",
        label: "Skus",
        kind: "text" as const,
        control: "param" as const,
        multi: true,
        required: false,
        appliesTo: ["stock_status"],
        scope: "widget" as const,
        value: ["{{nodes.top_products.output.rows[0].sku}}"],
      };
      const wire = (await experienceWire(
        ckptOf(
          {
            versionHash: exp.versionHash,
            fields: {
              ...fields,
              filters: { dashboard: [], byComponent: { stock_status: [leaked] } },
            },
          },
          fx.layout
        ),
        "alice",
        "en"
      ))!;
      expect(JSON.stringify(wire)).not.toContain("{{nodes.");
      expect(wire.dashboard.filters?.byComponent.stock_status).toEqual([]);
    });

    it("the served Blueprint.title is the dashboard's own title, localized — never the generate prompt", async () => {
      const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
      // Deliberately far from the fixture's own layout title, so a leak cannot hide behind a
      // coincidental substring match.
      const secretIntent = {
        objective: "PRIVATE_GENERATE_PROMPT: forecast Q3 regional attrition risk",
        source: "user" as const,
      };
      const r = artifactsToExperience({
        dashboardId: "dash_title",
        ownerId: "alice",
        layout: fx.layout,
        manifest: fx.manifest,
        intent: secretIntent,
        meta: META,
      });
      const exp = mustConvert(r);
      vi.mocked(getVersion).mockResolvedValue(exp);

      const ckpt = ckptOf({ versionHash: exp.versionHash, fields: r.fields }, fx.layout);

      const en = await experienceWire(ckpt, "alice", "en");
      expect(en?.blueprint.title).toBe(String(fx.layout.title));
      expect(en?.blueprint.title).toBe(en?.dashboard.title);

      const catalog = vi
        .spyOn(serverI18n, "catalog")
        .mockReturnValue({ [String(fx.layout.title)]: "Übersicht" });
      try {
        const de = await experienceWire(ckpt, "alice", "de");
        expect(de?.blueprint.title).toBe("Übersicht");
        expect(de?.blueprint.title).toBe(de?.dashboard.title);
      } finally {
        catalog.mockRestore();
      }

      expect(JSON.stringify(en)).not.toContain(secretIntent.objective);
    });

    it("a row without fields falls back to the layout's title", async () => {
      const { fx, exp } = await offlinePlan();
      vi.mocked(getVersion).mockResolvedValue(exp);
      const wire = await experienceWire(
        ckptOf({ versionHash: exp.versionHash }, fx.layout),
        "alice",
        "en"
      );
      expect(wire?.dashboard).toEqual({ title: String(fx.layout.title) });
    });

    it("a legacy row (no version hash) has no wire and never reads a version", async () => {
      const { fx } = await offlinePlan();
      vi.mocked(getVersion).mockClear();
      expect(await experienceWire(ckptOf({}, fx.layout), "alice", "en")).toBeUndefined();
      expect(getVersion).not.toHaveBeenCalled();
    });

    it("a compile error serves the degraded blueprint; the findings go to the server log only", async () => {
      const { fx, exp, fields } = await offlinePlan();
      // A node whose kind no catalogue knows: compile drops it with an error finding.
      const root = exp.root as ContainerNode;
      const broken: Experience = {
        ...exp,
        root: {
          ...root,
          children: root.children.map((c, i) =>
            i === 0 && c.kind === "semantic" ? { ...c, type: "no_such_widget_kind" } : c
          ),
        },
      };
      vi.mocked(getVersion).mockResolvedValue(broken);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const wire = await experienceWire(
        ckptOf({ versionHash: exp.versionHash, fields }, fx.layout),
        "alice",
        "en"
      );
      expect(wire?.blueprint).toBeDefined();
      expect(warn).toHaveBeenCalled();
      const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
      const code = /compiled with errors: ([a-z-]+)/.exec(logged)?.[1];
      expect(code).toBeDefined();
      expect(JSON.stringify(wire)).not.toContain(code as string);
    });

    it("refuses only a tree past the depth cap (nothing to degrade to)", async () => {
      const { fx, exp, fields } = await offlinePlan();
      let deep: ContainerNode = {
        id: "leaf",
        order: "a0",
        kind: "container",
        direction: "column",
        span: 12,
        children: [],
      };
      for (let i = 0; i < 300; i++)
        deep = {
          id: `c${i}`,
          order: "a0",
          kind: "container",
          direction: "column",
          span: 12,
          children: [deep],
        };
      vi.mocked(getVersion).mockResolvedValue({
        ...exp,
        root: { ...(exp.root as ContainerNode), children: [deep] },
      });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await expect(
        experienceWire(ckptOf({ versionHash: exp.versionHash, fields }, fx.layout), "alice", "en")
      ).rejects.toMatchObject({ status: 500, message: "this dashboard cannot be displayed" });
    });

    it("revisions are keyed: not the unkeyed hash a client could recompute from a guessed provider", () => {
      const unkeyed = createHash("sha256").update("h\u0000fp").digest("hex");
      expect(revisionOf("h", "fp")).toMatch(/^[0-9a-f]{64}$/);
      expect(revisionOf("h", "fp")).not.toBe(unkeyed);
      expect(revisionOf("h", "fp")).toBe(revisionOf("h", "fp"));
      expect(revisionOf("h", "fp2")).not.toBe(revisionOf("h", "fp"));
      // The handle and fingerprint are delimited: moving a byte across the boundary changes it.
      expect(revisionOf("ha", "b")).not.toBe(revisionOf("h", "ab"));
    });
  });
});

// Review P2-B: reading an UNCONVERTED row converts it in memory; rows are immutable, so that work
// (2-3 queries + the conversion + the log line) is done once per row, refusals included.
describe("in-memory conversion of a legacy row is memoized by checkpoint id", () => {
  afterEach(() => vi.restoreAllMocks());
  const query = vi.mocked(appDb.query) as unknown as ReturnType<typeof vi.fn>;
  const rowCalls = () =>
    query.mock.calls.filter(([sql]) => String(sql).includes("FROM app.checkpoints c JOIN")).length;
  const legacy = (id: string, layout: CheckpointRecord["layout"]): CheckpointRecord => ({
    id,
    dashboardId: "dash_m",
    seq: 1,
    kind: "generate" as CheckpointRecord["kind"],
    label: "l",
    layout,
    manifest: { nodes: [] },
  });

  it("N reads of one row convert once; a refused row is remembered and warns once", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const row = (id: string, layout: unknown) => ({
      id,
      dashboard_id: "dash_m",
      seq: 1,
      kind: "generate",
      label: "l",
      public_layout: layout,
      private_manifest: fx.manifest,
      parent_checkpoint_id: null,
      owner_id: fx.ownerId,
      created_at: new Date(0),
    });
    query.mockReset();
    query.mockImplementation(async (sql: string, params: string[]) => ({
      rows: String(sql).includes("FROM app.checkpoints c JOIN")
        ? params[0] === "ck_memo_ok"
          ? [row("ck_memo_ok", fx.layout)]
          : params[0] === "ck_memo_refused"
            ? [row("ck_memo_refused", { blueprintId: "x", title: "t", components: "not-a-list" })]
            : []
        : [],
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = await experienceForCopy(legacy("ck_memo_ok", fx.layout));
    expect(first).toBeDefined();
    for (let i = 0; i < 5; i++) await experienceForCopy(legacy("ck_memo_ok", fx.layout));
    expect(rowCalls()).toBe(1);

    for (let i = 0; i < 4; i++)
      expect(await experienceForCopy(legacy("ck_memo_missing", fx.layout))).toBeUndefined();
    expect(rowCalls()).toBe(2); // a missing row is remembered too

    warn.mockClear();
    for (let i = 0; i < 4; i++)
      await experienceForCopy(legacy("ck_memo_refused", fx.layout)).catch(() => undefined);
    expect(rowCalls()).toBe(3);
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
