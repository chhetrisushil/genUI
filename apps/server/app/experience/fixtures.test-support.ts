// apps/server/app/experience/fixtures.test-support.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { messageOf } from "@genui/i18n";
import type { PublicLayoutSchema } from "@genui/shared";
import { type Experience, compile } from "@loom-ui/core";
import { HYDRATION_PROJECTION_ID, HYDRATION_PROJECTION_VERSION } from "@loom-ui/hydration";
import type { Blueprint } from "@loom/blueprint-runtime";
import { jsonSchemaHash } from "@loom/core";
import { offlineTools } from "../../test/fixtures";
import { registerUserWidget } from "../compose/catalogue";
import type { PrivateExecutionManifest } from "../compose/manifest";
import { planToArtifacts } from "../compose/publicLayout";
import { type GeneratePlan, GeneratePlanSchema } from "../compose/validate";
import { makeDomainTools } from "../domain/tools";
import { OfflineLlmProvider } from "../llm/offline";
import { GENERATE_SYSTEM } from "../llm/prompts";
import { catalogFor } from "./catalog";
import { artifactsToExperience } from "./convert";

export interface LegacyFixture {
  name: string;
  ownerId: string;
  layout: PublicLayoutSchema;
  manifest: PrivateExecutionManifest;
  /** Finding codes the converter MUST report for this row (a row that must fail is still a fixture). */
  expectFindings?: string[];
}

const CORPUS_DIR = path.resolve(__dirname, "../../test/corpus/plans");

interface ToolPins {
  pins: Map<string, string>;
  schemas: Map<string, Record<string, unknown>>;
}

/** The offline harness's tool universe (its pins are the harness's own `hash-<tool>`). */
function offlinePins(): ToolPins {
  const tools = offlineTools();
  return {
    pins: new Map(tools.map((t) => [t.name, t.schemaHash])),
    schemas: new Map(tools.map((t) => [t.name, t.inputSchema])),
  };
}

/** The domain server's tools with the pin the MCP client computes for each (`jsonSchemaHash` of the input schema, McpClient.ts) — real pins, never invented. */
function domainPins(): ToolPins {
  const tools = makeDomainTools();
  return {
    pins: new Map(tools.map((t) => [t.name, jsonSchemaHash(t.inputSchema)])),
    schemas: new Map(tools.map((t) => [t.name, t.inputSchema])),
  };
}

function artifactsOf(
  plan: GeneratePlan,
  id: string,
  { pins, schemas }: ToolPins
): Pick<LegacyFixture, "layout" | "manifest"> {
  const { layout, manifest } = planToArtifacts(plan, id, plan.title, pins, schemas);
  return { layout, manifest };
}

/** The offline provider's fixed 6-widget plan (one dependent node, one script). */
export async function offlinePlan(): Promise<GeneratePlan> {
  const res = await new OfflineLlmProvider().complete({
    system: GENERATE_SYSTEM,
    messages: [{ role: "user", content: "sales & inventory overview" }],
  });
  return GeneratePlanSchema.parse(JSON.parse(res.content));
}

/** A static declarative user component, registered for its owner (idempotent: a Map set). */
export const FIXTURE_USER_OWNER = "carol";
export function registerFixtureUserWidget(): void {
  registerUserWidget(FIXTURE_USER_OWNER, {
    type: "kpi_badge",
    canonicalShape: "",
    shape: "",
    goodFor: "",
    defaultSize: { w: 3, h: 2 },
    static: true,
    render: { kind: "declarative", view: { nodes: [] } } as never,
  });
}

export async function legacyFixtures(): Promise<LegacyFixture[]> {
  const out: LegacyFixture[] = [];
  out.push({
    name: "offline-plan",
    ownerId: "alice",
    ...artifactsOf(await offlinePlan(), "dash_offline", offlinePins()),
  });
  const domain = domainPins();
  for (const f of fs
    .readdirSync(CORPUS_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const entry = JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, f), "utf8")) as {
      name: string;
      label: string;
      plan: unknown;
    };
    if (entry.label !== "valid") continue;
    const plan = GeneratePlanSchema.safeParse(entry.plan);
    if (!plan.success) continue;
    out.push({
      name: `corpus-${entry.name}`,
      ownerId: "alice",
      ...artifactsOf(plan.data, `dash_${entry.name}`, domain),
    });
  }
  // Hand-written legacy rows: shapes the corpus does not exercise.
  out.push({
    name: "views-and-static",
    ownerId: "alice",
    layout: {
      blueprintId: "dash_views",
      title: { kind: "localized", key: "dashboard.title", defaultMessage: "Ops" },
      views: [
        { id: "main", kind: "grid", title: "Overview" },
        {
          id: "notes",
          kind: "doc",
          title: { kind: "localized", key: "view.notes", defaultMessage: "Notes" },
        },
        { id: "steps", kind: "wizard", title: "Setup" },
      ],
      components: [
        {
          id: "rev",
          type: "metric_card",
          title: "Revenue",
          role: "what",
          position: { x: 0, y: 0, w: 4, h: 2 },
          viewId: "main",
          priority: "P0",
          opaqueHandle: "OPQ_001",
          config: {},
        },
        {
          id: "tbl",
          type: "data_table",
          title: "Top",
          role: "why",
          position: { x: 4, y: 0, w: 8, h: 4 },
          viewId: "main",
          priority: "P1",
          opaqueHandle: "OPQ_002",
          config: { hiddenColumns: ["Category"] },
        },
        // Document order is ARRAY order in a flow view (renderStack), not (y, x): f1 before n1.
        {
          id: "f1",
          type: "form",
          title: "Report",
          role: "why",
          position: { x: 0, y: 2, w: 12, h: 6 },
          viewId: "notes",
          priority: "P2",
          config: {
            form: { fields: [{ name: "metric", label: "Metric", kind: "text" }] },
            submit: { promptTemplate: "Build {{metric}}" },
          },
        },
        {
          id: "n1",
          type: "note",
          title: "About",
          role: "why",
          position: { x: 0, y: 0, w: 12, h: 2 },
          viewId: "notes",
          priority: "P2",
          config: { text: "Excludes refunds." },
        },
        {
          id: "s1",
          type: "note",
          title: "Step one",
          position: { x: 0, y: 0, w: 12, h: 2 },
          viewId: "steps",
          priority: "P2",
          config: { text: "Connect a source." },
        },
        {
          id: "s2",
          type: "note",
          title: "Step two",
          position: { x: 0, y: 2, w: 12, h: 2 },
          viewId: "steps",
          priority: "P2",
          config: { text: "Pick a metric." },
        },
      ],
      timeRange: { preset: "30d" },
    },
    manifest: {
      nodes: [
        {
          id: "rev",
          componentId: "rev",
          componentType: "metric_card",
          outputHandle: "OPQ_001",
          tool: "sales.summary",
          params: { from: "$now-30d", to: "$now" },
          dependsOn: [],
          expectedSchemaHash: "hash-sales.summary",
          reshape: {},
          priority: "P0",
          filterable: ["region"],
        },
        {
          id: "tbl",
          componentId: "tbl",
          componentType: "data_table",
          outputHandle: "OPQ_002",
          tool: "sales.top_products",
          params: { from: "$now-30d", to: "$now", limit: 10 },
          dependsOn: [],
          expectedSchemaHash: "hash-sales.top_products",
          reshape: {},
          priority: "P1",
        },
      ],
    },
  });
  registerFixtureUserWidget();
  out.push({
    name: "user-component-inline-data",
    ownerId: FIXTURE_USER_OWNER,
    layout: {
      blueprintId: "dash_user",
      title: "Badges",
      components: [
        {
          id: "b1",
          type: "kpi_badge",
          title: "Uptime",
          position: { x: 0, y: 0, w: 3, h: 2 },
          priority: "P2",
          config: { a2uiData: { label: "Uptime", value: "99.9%" } },
        },
      ],
    },
    manifest: { nodes: [] },
  });
  out.push({
    name: "dangling-dependency",
    ownerId: "alice",
    layout: {
      blueprintId: "dash_dangling",
      title: "Broken",
      components: [
        {
          id: "stock",
          type: "status_card",
          title: "Stock",
          role: "why",
          position: { x: 0, y: 0, w: 4, h: 2 },
          priority: "P1",
          opaqueHandle: "OPQ_001",
          config: {},
        },
      ],
    },
    manifest: {
      nodes: [
        {
          id: "stock",
          componentId: "stock",
          componentType: "status_card",
          outputHandle: "OPQ_001",
          tool: "inventory.levels",
          params: { skus: ["{{nodes.gone.output.rows[0].sku}}"] },
          dependsOn: ["gone"],
          expectedSchemaHash: "h",
          reshape: { script: "(() => ({ type: 'status', level: 'ok', headline: 'x' }))()" },
          priority: "P1",
        },
      ],
    },
    expectFindings: ["unresolved-template"],
  });
  // A row whose manifest never got a pin (`planToArtifacts` writes `pins.get(tool) ?? ""`): the
  // converter refuses it rather than invent a hash; the migration reports it NOT converted.
  out.push({
    name: "unpinned-tool",
    ownerId: "alice",
    layout: {
      blueprintId: "dash_unpinned",
      title: "Unpinned",
      components: [
        {
          id: "rev",
          type: "metric_card",
          title: "Revenue",
          position: { x: 0, y: 0, w: 4, h: 2 },
          priority: "P0",
          opaqueHandle: "OPQ_001",
          config: {},
        },
      ],
    },
    manifest: {
      nodes: [
        {
          id: "rev",
          componentId: "rev",
          componentType: "metric_card",
          outputHandle: "OPQ_001",
          tool: "sales.summary",
          params: { from: "$now-30d", to: "$now" },
          dependsOn: [],
          expectedSchemaHash: "",
          reshape: {},
          priority: "P0",
        },
      ],
    },
    expectFindings: ["schema-unpinned"],
  });
  return out;
}

/**
 * The Blueprint a viewer is served for a legacy fixture: converted to an Experience and compiled
 * for the web surface (no model, no database) — what `experienceWire` returns for it.
 */
export function compiledFor(fx: LegacyFixture): {
  blueprint: Blueprint;
  title: string;
  experience: Experience;
} {
  const r = artifactsToExperience({
    dashboardId: `dash_${fx.name}`,
    ownerId: fx.ownerId,
    layout: fx.layout,
    manifest: fx.manifest,
    intent: { objective: "fixture", source: "user" },
    meta: {
      author: fx.ownerId,
      createdAt: "2026-01-01T00:00:00.000Z",
      sourceKind: "genui.dashboard",
    },
  });
  if (r.experience === undefined) throw new Error(`${fx.name}: ${JSON.stringify(r.findings)}`);
  const title = messageOf(fx.layout.title);
  const { blueprint } = compile(r.experience, {
    surface: "web",
    catalog: catalogFor(fx.ownerId),
    hydrationProjectionId: HYDRATION_PROJECTION_ID,
    hydrationProjectionVersion: HYDRATION_PROJECTION_VERSION,
    resolveLabel: (l) => l.fallback,
    title: { key: title, fallback: title },
  });
  return { blueprint, title, experience: r.experience };
}
