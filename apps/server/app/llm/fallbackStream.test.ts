import { assembleStream } from "@loomwork/llm";
import type { LlmProvider, LlmRequest, LlmResponse, LlmStreamChunk } from "@loomwork/llm";
import { describe, expect, it } from "vitest";
import { FallbackProvider, OfflineLlmProvider } from "./offline";
import { LlmQuotaError } from "./provider";

// ── The provider genUI actually WIRES must be able to stream ─────────────────
// The gap this exists to close: loom's `createLlmEffect` chooses `complete`
// whenever `provider.stream === undefined`, by design, so that swapping a
// provider cannot become a runtime failure. genUI wires a FallbackProvider —
// not the Gemini provider — and it had no `stream`. So GENUI_LLM_STREAM=1
// switched on a path that silently chose `complete` anyway: the flag read as
// enabled, the K8.4 guard never ran, and nothing anywhere failed.
//
// geminiStream.test.ts proves the Gemini provider's wire format. This proves the
// WRAPPER preserves it, which is what production runs.

const REQ: LlmRequest = { messages: [{ role: "user", content: "hi" }] };

/** A primary that streams two deltas and a terminal chunk. */
const streaming = (onCall?: () => void): LlmProvider => ({
  async complete(): Promise<LlmResponse> {
    return { content: "livelive", stopReason: "end_turn" };
  },
  async *stream(): AsyncIterable<LlmStreamChunk> {
    onCall?.();
    yield { delta: "live", done: false };
    yield { delta: "live", done: false };
    yield {
      delta: "",
      done: true,
      stopReason: "end_turn",
      usage: { inputTokens: 3, outputTokens: 4 },
    };
  },
});

/** A primary that fails before producing anything. */
const failsWith = (err: unknown): LlmProvider => ({
  async complete(): Promise<LlmResponse> {
    throw err;
  },
  // biome-ignore lint/correctness/useYield: fails before it can yield
  async *stream(): AsyncIterable<LlmStreamChunk> {
    throw err;
  },
});

async function drain(p: LlmProvider): Promise<LlmStreamChunk[]> {
  const out: LlmStreamChunk[] = [];
  for await (const c of (p.stream as NonNullable<LlmProvider["stream"]>)(REQ)) out.push(c);
  return out;
}

describe("FallbackProvider.stream", () => {
  it("exists — without it the flag is a no-op", () => {
    // The assertion that would have caught the original defect on its own.
    const p = new FallbackProvider(streaming(), new OfflineLlmProvider());
    expect(typeof p.stream).toBe("function");
  });

  it("passes the primary's chunks straight through", async () => {
    const chunks = await drain(new FallbackProvider(streaming(), new OfflineLlmProvider()));
    expect(assembleStream(chunks).content).toBe("livelive");
    expect(chunks.filter((c) => c.done)).toHaveLength(1);
  });

  it("degrades to offline when the primary is out of quota BEFORE any delta", async () => {
    let fellBack: unknown;
    const p = new FallbackProvider(
      failsWith(new LlmQuotaError("quota", 429)),
      new OfflineLlmProvider(),
      (e) => {
        fellBack = e;
      }
    );
    const chunks = await drain(p);
    expect(fellBack).toBeInstanceOf(LlmQuotaError);
    expect(chunks[chunks.length - 1]?.done).toBe(true);
    expect(assembleStream(chunks).content.length).toBeGreaterThan(0);
  });

  it("degrades on a dead host (fetch TypeError) too", async () => {
    const p = new FallbackProvider(
      failsWith(new TypeError("fetch failed")),
      new OfflineLlmProvider()
    );
    const chunks = await drain(p);
    expect(chunks[chunks.length - 1]?.done).toBe(true);
  });

  it("propagates a non-degradable error instead of hiding it behind offline", async () => {
    const p = new FallbackProvider(failsWith(new Error("bad request")), new OfflineLlmProvider());
    await expect(drain(p)).rejects.toThrow(/bad request/);
  });

  it("does NOT switch to offline once a delta has been delivered", async () => {
    // Restarting mid-stream would either duplicate the text the caller already
    // holds or replace a real answer with a canned one mid-sentence.
    const midStreamFailure: LlmProvider = {
      async complete(): Promise<LlmResponse> {
        return { content: "", stopReason: "end_turn" };
      },
      async *stream(): AsyncIterable<LlmStreamChunk> {
        yield { delta: "partial", done: false };
        throw new LlmQuotaError("quota mid-stream", 429);
      },
    };
    let fellBack = false;
    const p = new FallbackProvider(midStreamFailure, new OfflineLlmProvider(), () => {
      fellBack = true;
    });
    await expect(drain(p)).rejects.toThrow(/mid-stream/);
    expect(fellBack).toBe(false);
  });

  it("still honours the fallback policy when the primary cannot stream at all", async () => {
    // complete-only primary: the wrapper must not simply have no stream.
    const completeOnly: LlmProvider = {
      async complete(): Promise<LlmResponse> {
        throw new LlmQuotaError("quota", 429);
      },
    };
    const chunks = await drain(new FallbackProvider(completeOnly, new OfflineLlmProvider()));
    expect(chunks[chunks.length - 1]?.done).toBe(true);
    expect(assembleStream(chunks).content.length).toBeGreaterThan(0);
  });
});
