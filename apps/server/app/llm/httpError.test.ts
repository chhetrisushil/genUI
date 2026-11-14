import http from "node:http";
import type { AddressInfo } from "node:net";
import { TypedFailure } from "@loomwork/core";
import { LlmHttpError } from "@loomwork/llm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { middleware } from "../middleware";
import { GeminiJsonProvider, googleCodesOf, isClientHttpError } from "./provider";

// ── A non-retryable Gemini answer is loom's typed LlmHttpError, never the body ──
// The body of an error response can echo the prompt, and an Error message lands
// in logs and in the event log, so nothing of it may ride on the thrown error
// except Google's fixed enum codes (error.status, ErrorInfo.reason), which are
// what an operator needs to tell "bad key" from "model not found".

const PROMPT_ECHO = "SECRET-PROMPT-TEXT-7f3a";

// Google's actual shape for a bad key: HTTP 400, ErrorInfo reason API_KEY_INVALID.
const BAD_KEY_BODY = JSON.stringify({
  error: {
    code: 400,
    message: `API key not valid. Please pass a valid API key. (${PROMPT_ECHO})`,
    status: "INVALID_ARGUMENT",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "API_KEY_INVALID",
        domain: "googleapis.com",
      },
    ],
  },
});
const BAD_REQUEST_BODY = JSON.stringify({
  error: {
    code: 400,
    message: `Invalid JSON payload near: ${PROMPT_ECHO}`,
    status: "INVALID_ARGUMENT",
  },
});

let server: http.Server;
let baseUrl: string;
let calls = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    calls++;
    const answer = (status: number, body: string) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    };
    // The model name in the path picks the scripted answer.
    const url = req.url ?? "";
    if (url.includes("/models/bad-key:")) answer(400, BAD_KEY_BODY);
    else if (url.includes("/models/forbidden:")) answer(403, "{}");
    else answer(400, BAD_REQUEST_BODY);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const provider = (model: string) => new GeminiJsonProvider({ apiKey: "k", model, baseUrl });
const ask = { messages: [{ role: "user" as const, content: "hi" }] };

async function failureOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

describe("GeminiJsonProvider non-retryable errors", () => {
  it("a 400 naming API_KEY_INVALID is LlmHttpError kind auth, with no body in the message", async () => {
    const err = await failureOf(provider("bad-key").complete(ask));
    expect(err).toBeInstanceOf(LlmHttpError);
    expect(err).toMatchObject({ status: 400, provider: "gemini", kind: "auth" });
    expect((err as Error).message).not.toContain(PROMPT_ECHO);
    expect((err as Error).message).toBe("Gemini API error 400 (INVALID_ARGUMENT, API_KEY_INVALID)");
  });

  it("a 403 is kind auth", async () => {
    const err = await failureOf(provider("forbidden").complete(ask));
    expect(err).toMatchObject({ status: 403, kind: "auth" });
  });

  it("a plain 400 is LlmHttpError with no kind and no body, on the stream path too", async () => {
    const err = await failureOf(
      (async () => {
        for await (const _ of provider("plain").stream(ask)) {
          // drain
        }
      })()
    );
    expect(err).toBeInstanceOf(LlmHttpError);
    expect((err as LlmHttpError).kind).toBeUndefined();
    expect((err as Error).message).not.toContain(PROMPT_ECHO);
  });
});

describe("googleCodesOf", () => {
  it("returns only Google's enum codes, never the free-text message", () => {
    expect(googleCodesOf(BAD_KEY_BODY)).toEqual({
      status: "INVALID_ARGUMENT",
      reasons: ["API_KEY_INVALID"],
    });
    expect(googleCodesOf(BAD_REQUEST_BODY)).toEqual({ status: "INVALID_ARGUMENT", reasons: [] });
    expect(googleCodesOf("not json")).toEqual({ reasons: [] });
    expect(googleCodesOf("null")).toEqual({ reasons: [] });
  });

  it("drops a code field that carries anything but an upper-snake enum", () => {
    const body = JSON.stringify({
      error: {
        status: `echo ${PROMPT_ECHO}`,
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: PROMPT_ECHO }],
      },
    });
    expect(googleCodesOf(body)).toEqual({ reasons: [] });
  });
});

describe("retry middleware skips a model-API client error", () => {
  it("classifies 3xx/4xx as client errors, but not the transient 408/409/429/499 or 5xx", () => {
    expect(isClientHttpError(new LlmHttpError("gemini", 400, "auth"))).toBe(true);
    expect(isClientHttpError(new LlmHttpError("gemini", 404))).toBe(true);
    expect(isClientHttpError(new LlmHttpError("gemini", 302))).toBe(true);
    for (const transient of [408, 409, 429, 499]) {
      expect(isClientHttpError(new LlmHttpError("gemini", transient))).toBe(false);
    }
    expect(isClientHttpError(new LlmHttpError("gemini", 500))).toBe(false);
    expect(isClientHttpError(new TypedFailure("x", {}))).toBe(false);
  });

  it("a refused key reaches the server once, not 1 + maxRetries times", async () => {
    const retry = middleware[middleware.length - 1];
    if (retry === undefined) throw new Error("retry middleware missing");
    const before = calls;
    const p = provider("bad-key");
    // biome-ignore lint/suspicious/noExplicitAny: the middleware's ctx/next shape is loom-internal
    const run = (retry as any)({ effectId: "llm.complete" }, ask, () => p.complete(ask));
    await expect(Promise.resolve(run)).rejects.toBeInstanceOf(LlmHttpError);
    expect(calls - before).toBe(1);
  });

  it("an error marked retryable: false (loom's control-plane refusal) is not retried", async () => {
    const retry = middleware[middleware.length - 1];
    let attempts = 0;
    const refusal = Object.assign(new Error("rate limited"), { retryable: false as const });
    // biome-ignore lint/suspicious/noExplicitAny: the middleware's ctx/next shape is loom-internal
    const run = (retry as any)({ effectId: "mcp.invoke" }, {}, async () => {
      attempts++;
      throw refusal;
    });
    await expect(Promise.resolve(run)).rejects.toBe(refusal);
    expect(attempts).toBe(1);
  });
});
