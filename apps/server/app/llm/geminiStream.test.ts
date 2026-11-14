import http from "node:http";
import type { AddressInfo } from "node:net";
import { runLlmProviderConformance } from "@loomwork/conformance";
import type { LlmRequest } from "@loomwork/llm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GeminiJsonProvider } from "./provider";

// ── Streamed ≡ buffered, against the real provider ───────────────────────────
// loom's R8 parity contract: a streamed result MUST equal what `complete`
// returns. It is not a nicety — a `stream` that drops `toolCalls` turns a
// tool-using turn into a text answer, and one that drops `usage` meters nothing.
//
// Proven against a scripted Gemini rather than a live model, for the reason
// loom's own suite states: parity requires a provider that answers the same
// request the same way, which a live model at temperature does not. The provider
// under test is the REAL GeminiJsonProvider, pointed at this server through the
// GENUI_GEMINI_BASE_URL override that already exists for dev/mocking.

const TEXT_PARTS = ['{"summary":"revenue up 12%",', '"components":[]}'];
// A request that advertises a tool is answered with a functionCall (the ReAct
// agent path), so R8 parity is proven on a turn that actually calls a tool — a
// text-only request could never observe a stream that drops `toolCalls`.
const TOOL_CALL = { name: "list_orders", args: { region: "emea", limit: 5 } };
const TOOL_REQUEST: LlmRequest = {
  messages: [{ role: "user", content: "list recent EMEA orders" }],
  tools: [
    {
      name: "list_orders",
      description: "List recent orders for a region",
      inputSchema: {
        type: "object",
        properties: { region: { type: "string" }, limit: { type: "number" } },
      },
    },
  ],
};
const USAGE = { promptTokenCount: 120, candidatesTokenCount: 40, thoughtsTokenCount: 7 };

let server: http.Server;
let baseUrl: string;

/** The same turn over both wire calls: whole-body JSON, and SSE frames. */
function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
  let body = "";
  req.on("data", (c: Buffer) => {
    body += c.toString();
  });
  req.on("end", () => respond(req.url ?? "", body, res));
}

function respond(url: string, body: string, res: http.ServerResponse): void {
  const wantsTool = (JSON.parse(body) as { tools?: unknown[] }).tools !== undefined;
  if (wantsTool) {
    // Gemini answers a tool turn with a functionCall part and finishReason STOP;
    // on the stream it arrives as its own frame, with usage on the last one.
    const candidate = { content: { parts: [{ functionCall: TOOL_CALL }] }, finishReason: "STOP" };
    if (url.includes(":streamGenerateContent")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ candidates: [candidate], usageMetadata: USAGE })}`);
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ candidates: [candidate], usageMetadata: USAGE }));
    }
    return;
  }
  if (url.includes(":streamGenerateContent")) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    // Deliberately awkward framing: two data: lines in one frame, and a JSON
    // object split mid-object across writes — both are things a real SSE stream
    // does and both break a naive per-read parser.
    // CRLF framing, and NO trailing blank line after the last frame — both are
    // what Gemini actually sends. An earlier mock used "\n\n" and a terminated
    // final frame, so it passed against a reader that found zero frames in a real
    // response and dropped the terminal chunk. Reproduce the wire, not a tidy
    // version of it.
    const frames = TEXT_PARTS.map(
      (t) =>
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\r\n\r\n`
    );
    const tail = `data: ${JSON.stringify({
      candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
      usageMetadata: USAGE,
    })}`;
    const whole = frames.join("") + tail;
    res.write(whole.slice(0, 40));
    res.write(whole.slice(40));
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      candidates: [
        { content: { parts: TEXT_PARTS.map((t) => ({ text: t })) }, finishReason: "STOP" },
      ],
      usageMetadata: USAGE,
    })
  );
}

beforeAll(async () => {
  server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const provider = (): GeminiJsonProvider =>
  new GeminiJsonProvider({ apiKey: "test-key", model: "gemini-flash-latest", baseUrl });

// loom's own SPI suite — complete/stream shape, single termination, and parity.
runLlmProviderConformance(() => provider(), "GeminiJsonProvider", { toolRequest: TOOL_REQUEST });

describe("GeminiJsonProvider.stream", () => {
  it("reassembles a JSON object split across TCP reads", async () => {
    // The failure this guards: parsing per-read instead of per-frame yields
    // intermittent syntax errors under exactly the load that hides them.
    const chunks: string[] = [];
    for await (const c of provider().stream({ messages: [{ role: "user", content: "hi" }] })) {
      if (!c.done) chunks.push(c.delta);
    }
    expect(chunks.join("")).toBe(TEXT_PARTS.join(""));
    expect(JSON.parse(chunks.join(""))).toMatchObject({ summary: "revenue up 12%" });
  });

  it("folds thinking tokens into output, exactly as complete does", async () => {
    // 40 candidates + 7 thoughts. Undercounting here understates real spend, and
    // it is what K8.4's budget guard reads.
    const chunks = [];
    for await (const c of provider().stream({ messages: [{ role: "user", content: "hi" }] })) {
      chunks.push(c);
    }
    const terminal = chunks[chunks.length - 1];
    expect(terminal.usage).toEqual({ inputTokens: 120, outputTokens: 47 });
    const completed = await provider().complete({ messages: [{ role: "user", content: "hi" }] });
    expect(terminal.usage).toEqual(completed.usage);
  });

  it("emits no delta for a functionCall part", async () => {
    // A functionCall carries no text; emitting one as a delta would inject JSON
    // the model never wrote into the assembled content and break parity.
    const s2 = http.createServer((_q, r) => {
      r.writeHead(200, { "content-type": "text/event-stream" });
      r.end(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ functionCall: { name: "sales.summary", args: { d: 30 } } }] },
              finishReason: "STOP",
            },
          ],
        })}\n\n`
      );
    });
    await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
    try {
      const p = new GeminiJsonProvider({ apiKey: "k", model: "gemini-flash-latest", baseUrl: url });
      const out = [];
      for await (const c of p.stream({ messages: [{ role: "user", content: "hi" }] })) out.push(c);
      expect(out.filter((c) => !c.done)).toHaveLength(0);
      expect(out[out.length - 1]).toMatchObject({
        done: true,
        stopReason: "tool_use",
        toolCalls: [{ id: "sales.summary-0", name: "sales.summary", input: { d: 30 } }],
      });
    } finally {
      await new Promise<void>((r) => s2.close(() => r()));
    }
  });

  it("retries a 429 exactly as complete does, then raises a no-retry quota error", async () => {
    // The instinct is that a stream cannot safely retry. It can here: every
    // retryable condition is an HTTP status decided BEFORE the body is read, so
    // no delta has reached the caller. That is what makes enabling streaming
    // cost no rate-limit resilience — it would have, on separate loops.
    let attempts = 0;
    const s3 = http.createServer((_q, r) => {
      attempts++;
      r.writeHead(429, { "content-type": "text/plain" });
      r.end("rate limited");
    });
    await new Promise<void>((r) => s3.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;
    try {
      const p = new GeminiJsonProvider({
        apiKey: "k",
        model: "gemini-flash-latest",
        baseUrl: url,
        maxRetries: 1,
        maxTotalWaitMs: 1_500, // keep the backoff inside the test budget
      });
      const drain = async () => {
        for await (const _ of p.stream({ messages: [{ role: "user", content: "hi" }] }));
      };
      await expect(drain()).rejects.toMatchObject({ name: "LlmQuotaError", noRetry: true });
      // > 1 is the assertion that matters: a single attempt would mean the stream
      // path had quietly lost the backoff that `complete` has always had.
      expect(attempts).toBeGreaterThan(1);

      // And the same policy on the buffered path, from the same shared loop.
      const before = attempts;
      await expect(
        p.complete({ messages: [{ role: "user", content: "hi" }] })
      ).rejects.toMatchObject({ name: "LlmQuotaError" });
      expect(attempts - before).toBeGreaterThan(1);
    } finally {
      await new Promise<void>((r) => s3.close(() => r()));
    }
  }, 15_000);
});

describe("GeminiJsonProvider tool declarations", () => {
  it("sends a strict tool schema as parametersJsonSchema, never `parameters`", async () => {
    // `parameters` is an OpenAPI subset that has 400'd on `additionalProperties`; the agent
    // tools' strict schemas carry it. Checked on both wire calls.
    const bodies: Record<string, unknown>[] = [];
    const s = http.createServer((q, r) => {
      let b = "";
      q.on("data", (c: Buffer) => {
        b += c.toString();
      });
      q.on("end", () => {
        bodies.push(JSON.parse(b));
        const cand = { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" };
        if (q.url?.includes(":streamGenerateContent")) {
          r.writeHead(200, { "content-type": "text/event-stream" });
          r.end(`data: ${JSON.stringify({ candidates: [cand] })}`);
        } else {
          r.writeHead(200, { "content-type": "application/json" });
          r.end(JSON.stringify({ candidates: [cand] }));
        }
      });
    });
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const strict = {
      type: "object",
      properties: { from: { type: "string" } },
      required: ["from"],
      additionalProperties: false,
    };
    const req: LlmRequest = {
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "sales.summary", description: "d", inputSchema: strict }],
    };
    try {
      const p = new GeminiJsonProvider({ apiKey: "k", model: "gemini-flash-latest", baseUrl: url });
      await p.complete(req);
      for await (const _ of p.stream(req));
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        const decl = (body.tools as { functionDeclarations: Record<string, unknown>[] }[])[0]
          .functionDeclarations[0];
        expect(decl.parametersJsonSchema).toEqual(strict);
        expect(decl).not.toHaveProperty("parameters");
      }
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
});
