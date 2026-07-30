import { type IngestIR, IngestIRSchema, heuristicTextToIR, irToBlueprint } from "@genui/shared";
import type { Blueprint } from "@genui/shared";
import type { LoomApp } from "@loom/app";
import { UserFacingError } from "../errors";
import { IngestBlueprintFlow, type IngestFlowOutput } from "../flows/ingest-blueprint/flow";
import { INGEST_SYSTEM } from "../llm/prompts";
import { type LineageRecord, createLineage, getVersion, putVersion } from "../store/blueprints";
import { newId } from "../store/db";
import { gemini } from "../wiring";

// ── Ingestion service (design §4) ────────────────────────────────────────────
// Turn a Figma file, a PRD/prompt, or a screenshot into a NEW authoring blueprint
// lineage — an UNBOUND version whose widgets carry semantic labels. Figma and
// PRD/prompt run through the ingest-blueprint flow (auditable run); screenshot
// uses a Gemini vision call (the text-effect layer is not multimodal), degrading
// to a deterministic sketch when the model is unavailable. Data wiring is a later
// step, so the produced blueprint has no providers.

let app: LoomApp;
export function bindIngestApp(a: LoomApp): void {
  app = a;
}

export type IngestKind = "figma" | "prd" | "prompt" | "screenshot";

export interface IngestInput {
  ownerId: string;
  kind: IngestKind;
  title?: string;
  /** kind=figma */
  figma?: unknown;
  /** kind=prd|prompt */
  text?: string;
  /** kind=screenshot — base64 (no data: prefix) + mime type */
  imageBase64?: string;
  mimeType?: string;
}

export interface IngestResult {
  lineage: LineageRecord;
  head: Blueprint;
  fellBack: boolean;
  tokens: { input: number; output: number };
}

async function runIngestFlow(input: {
  kind: "figma" | "prd" | "prompt";
  figma?: unknown;
  text?: string;
  title?: string;
}): Promise<IngestFlowOutput> {
  const executionId = `ingest-${newId("exec")}`;
  const handle = await app.runtime.start(
    IngestBlueprintFlow as Parameters<LoomApp["runtime"]["start"]>[0],
    input,
    { executionId }
  );
  const state = await handle.waitForCompletion();
  return state.variables._output as IngestFlowOutput;
}

/** Screenshot → IR via a Gemini vision call, or a deterministic sketch offline. */
async function screenshotToIR(
  imageBase64: string,
  mimeType: string,
  title: string
): Promise<{ ir: IngestIR; fellBack: boolean; tokens: { input: number; output: number } }> {
  if (!gemini.hasKey()) {
    return {
      ir: heuristicTextToIR(
        "Header\nPrimary metric\nTrend over time\nBreakdown by category\nRecent records table",
        title
      ),
      fellBack: true,
      tokens: { input: 0, output: 0 },
    };
  }
  try {
    const res = await gemini.completeVision({
      imageBase64,
      mimeType,
      system: INGEST_SYSTEM,
      prompt:
        "Analyze this UI screenshot and produce the layout IR (JSON) exactly as specified. Infer sensible widget titles and components from what you see.",
    });
    const parsed = IngestIRSchema.safeParse(JSON.parse(res.content));
    if (!parsed.success) throw new Error("vision output failed IR validation");
    return {
      ir: parsed.data,
      fellBack: false,
      tokens: { input: res.usage?.inputTokens ?? 0, output: res.usage?.outputTokens ?? 0 },
    };
  } catch {
    // Vision unavailable / malformed — degrade to a labeled sketch (the design
    // positions screenshot as the lowest-fidelity, starting-sketch path).
    return {
      ir: heuristicTextToIR(
        "Header\nPrimary metric\nTrend over time\nBreakdown by category\nRecent records table",
        title
      ),
      fellBack: true,
      tokens: { input: 0, output: 0 },
    };
  }
}

export async function ingestBlueprint(input: IngestInput): Promise<IngestResult> {
  const fallbackTitle = input.title?.trim() || "Imported blueprint";
  let ir: IngestIR;
  let fellBack = false;
  let tokens = { input: 0, output: 0 };

  if (input.kind === "figma") {
    if (input.figma === undefined) throw new UserFacingError("figma payload is required", 400);
    const out = await runIngestFlow({ kind: "figma", figma: input.figma, title: fallbackTitle });
    ir = out.ir;
    fellBack = out.fellBack;
    tokens = out.tokens;
  } else if (input.kind === "prd" || input.kind === "prompt") {
    if (!input.text?.trim()) throw new UserFacingError("text is required", 400);
    const out = await runIngestFlow({ kind: input.kind, text: input.text, title: fallbackTitle });
    ir = out.ir;
    fellBack = out.fellBack;
    tokens = out.tokens;
  } else {
    if (!input.imageBase64) throw new UserFacingError("imageBase64 is required", 400);
    const out = await screenshotToIR(
      input.imageBase64,
      input.mimeType ?? "image/png",
      fallbackTitle
    );
    ir = out.ir;
    fellBack = out.fellBack;
    tokens = out.tokens;
  }

  // IR → unbound blueprint → persist as a new content-addressed lineage.
  const blueprintId = newId("bp");
  const genesis = irToBlueprint(ir, {
    blueprintId,
    author: input.ownerId,
    sourceKind: input.kind,
    createdAt: new Date().toISOString(),
  });
  const genesisVersion = await putVersion(genesis);
  const title = (input.title?.trim() || ir.title || "Imported blueprint").slice(0, 120);
  const lineage = await createLineage({
    id: blueprintId,
    title,
    ownerId: input.ownerId,
    genesisVersion,
    sourceKind: input.kind,
  });
  const head = (await getVersion(genesisVersion)) as Blueprint;
  return { lineage, head, fellBack, tokens };
}
