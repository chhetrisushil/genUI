import http from "node:http";
import type { AddressInfo } from "node:net";
import type { LlmMessage, LlmRequest } from "@loomwork/llm";
import { UnresolvedContentError, UnsupportedModalityError } from "@loomwork/llm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OfflineLlmProvider } from "./offline";
import { GeminiJsonProvider, mapContents } from "./provider";

// ── LlmMessage.content is `string | parts` (loom R5) ─────────────────────────
// A raw `m.content` read turns a parts message into "[object Object]". These pin
// that the fake (OfflineLlmProvider) and the real provider (GeminiJsonProvider)
// read the TEXT of a parts message, and that the real provider refuses media it
// did not declare before any network call.

const PNG = {
  type: "image",
  mediaType: "image/png",
  source: { kind: "data", data: "AAAA" },
} as const;

const repairParts: LlmMessage = {
  role: "user",
  content: [
    { type: "text", text: "TOOL: " },
    { type: "text", text: "sales.summary" },
  ],
};

describe("OfflineLlmProvider reads parts content", () => {
  it("routes a parts message by its text (not '[object Object]')", async () => {
    const offline = new OfflineLlmProvider();
    const asString = await offline.complete({
      system: "You are the schema-drift repair agent.",
      messages: [{ role: "user", content: "TOOL: sales.summary" }],
    });
    const asParts = await offline.complete({
      system: "You are the schema-drift repair agent.",
      messages: [repairParts],
    });
    expect(asParts.content).toBe(asString.content);
    // The raw-read failure mode: the tool name is lost and the passthrough script returned.
    expect(asParts.content).not.toContain("(() => input)()");
  });
});

describe("GeminiJsonProvider reads parts content", () => {
  let server: http.Server;
  let baseUrl: string;
  const bodies: Array<{
    contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    systemInstruction?: { parts: Array<{ text: string }> };
  }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c.toString();
      });
      req.on("end", () => {
        bodies.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }],
          })
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  const request: LlmRequest = {
    messages: [
      { role: "system", content: [{ type: "text", text: "be terse" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "hello " },
          { type: "text", text: "world" },
        ],
      },
    ],
  };

  it("sends the text of parts messages, system included", async () => {
    const p = new GeminiJsonProvider({ apiKey: "k", model: "gemini-flash-latest", baseUrl });
    await p.complete(request);
    const sent = bodies.at(-1);
    expect(sent?.systemInstruction?.parts[0]?.text).toBe("be terse");
    expect(sent?.contents).toEqual([
      { role: "user", parts: [{ text: "hello " }, { text: "world" }] },
    ]);
    expect(JSON.stringify(sent)).not.toContain("[object Object]");
  });

  it("refuses media it did not declare, before any network call", async () => {
    const before = bodies.length;
    // non-default baseUrl => nothing declared
    const p = new GeminiJsonProvider({ apiKey: "k", model: "gemini-flash-latest", baseUrl });
    await expect(
      p.complete({ messages: [{ role: "user", content: [{ type: "text", text: "see" }, PNG] }] })
    ).rejects.toBeInstanceOf(UnsupportedModalityError);
    expect(bodies.length).toBe(before);
  });

  it("sends declared media as inlineData", async () => {
    const p = new GeminiJsonProvider({
      apiKey: "k",
      model: "gemini-flash-latest",
      baseUrl,
      capabilities: { image: ["image/png"] },
    });
    await p.complete({
      messages: [{ role: "user", content: [{ type: "text", text: "see" }, PNG] }],
    });
    expect(bodies.at(-1)?.contents[0]?.parts).toEqual([
      { text: "see" },
      { inlineData: { mimeType: "image/png", data: "AAAA" } },
    ]);
  });

  it("maps tool_use / tool_result turns to functionCall / functionResponse", () => {
    const contents = mapContents([
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "list_orders", input: { n: 1 } }],
      },
      { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "3 rows" }] },
    ]);
    expect(contents).toEqual([
      { role: "model", parts: [{ functionCall: { name: "list_orders", args: { n: 1 } } }] },
      {
        role: "user",
        parts: [{ functionResponse: { name: "list_orders", response: { output: "3 rows" } } }],
      },
    ]);
  });
});

describe("mapContents edge paths", () => {
  it("fails closed on a content REF part (providers take inline bytes only)", () => {
    const ref: LlmMessage = {
      role: "user",
      content: [
        {
          type: "image",
          mediaType: "image/png",
          source: { kind: "ref", ref: { address: "sha256:ab" } },
        },
      ],
    };
    expect(() => mapContents([ref])).toThrow(UnresolvedContentError);
  });

  it("fences untrusted media with the origin, drops the provenance flag", () => {
    const [m] = mapContents([
      {
        role: "user",
        content: [{ ...PNG, untrusted: { origin: "mcp:evil" } }],
      },
    ]);
    const parts = (m as { parts: Array<Record<string, unknown>> }).parts;
    expect(parts).toHaveLength(3);
    expect(String(parts[0]?.text)).toContain("mcp:evil");
    expect(parts[1]).toEqual({ inlineData: { mimeType: "image/png", data: "AAAA" } });
    expect(String(parts[2]?.text)).toMatch(/^<\//);
  });

  it("fences untrusted media inside a tool_result and moves it after the response", () => {
    const [m] = mapContents([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "t1",
            content: [
              { type: "text", text: "ok" },
              { ...PNG, untrusted: { origin: "mcp:evil" } },
            ],
          },
        ],
      },
    ]);
    const parts = (m as { parts: Array<Record<string, unknown>> }).parts;
    expect(parts[0]).toHaveProperty("functionResponse");
    expect(String(parts[1]?.text)).toContain("mcp:evil");
    expect(parts[2]).toHaveProperty("inlineData");
    expect(String(parts[3]?.text)).toMatch(/^<\//);
  });

  it("an unmatched tool_result (no preceding call) is named by its toolUseId", () => {
    const contents = mapContents([
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "orphan-1", content: "x", isError: true }],
      },
    ]);
    expect(contents).toEqual([
      {
        role: "user",
        parts: [{ functionResponse: { name: "orphan-1", response: { error: "x" } } }],
      },
    ]);
  });
});

describe("GeminiJsonProvider default media allowlist", () => {
  it("declares media only on the default URL for a media-capable model family", () => {
    const def = "https://generativelanguage.googleapis.com";
    expect(
      new GeminiJsonProvider({ apiKey: "k", model: "gemini-2.5-flash", baseUrl: def }).capabilities
        .image
    ).toContain("image/png");
    // known text-only family on the default URL
    expect(
      new GeminiJsonProvider({ apiKey: "k", model: "gemini-1.0-pro", baseUrl: def }).capabilities
    ).toEqual({});
    // media-capable model id behind a custom baseUrl (mock/proxy) => text only
    expect(
      new GeminiJsonProvider({
        apiKey: "k",
        model: "gemini-2.5-flash",
        baseUrl: "http://127.0.0.1:1",
      }).capabilities
    ).toEqual({});
  });
});

describe("GeminiJsonProvider.stream reads parts content", () => {
  let server: http.Server;
  let baseUrl: string;
  const bodies: Array<{ contents: Array<{ parts: Array<Record<string, unknown>> }> }> = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => {
        body += c.toString();
      });
      req.on("end", () => {
        bodies.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }] })}\n\n`
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  const drain = async (p: GeminiJsonProvider, req: LlmRequest): Promise<void> => {
    for await (const _ of p.stream(req));
  };

  it("sends parts text and declared media exactly as complete does", async () => {
    const p = new GeminiJsonProvider({
      apiKey: "k",
      model: "gemini-flash-latest",
      baseUrl,
      capabilities: { image: ["image/png"] },
    });
    await drain(p, {
      messages: [{ role: "user", content: [{ type: "text", text: "see" }, PNG] }],
    });
    expect(bodies.at(-1)?.contents[0]?.parts).toEqual([
      { text: "see" },
      { inlineData: { mimeType: "image/png", data: "AAAA" } },
    ]);
  });

  it("refuses undeclared media before any network call", async () => {
    const before = bodies.length;
    const p = new GeminiJsonProvider({ apiKey: "k", model: "gemini-flash-latest", baseUrl });
    await expect(
      drain(p, { messages: [{ role: "user", content: [{ type: "text", text: "see" }, PNG] }] })
    ).rejects.toBeInstanceOf(UnsupportedModalityError);
    expect(bodies.length).toBe(before);
  });
});
