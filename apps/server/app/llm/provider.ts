import {
  type LlmCapabilities,
  LlmHttpError,
  type LlmMediaPart,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmResponse,
  type LlmResultPart,
  type LlmStreamChunk,
  type LlmToolCall,
  assertRequestSupported,
  fenceUntrustedMedia,
  inlineData,
  textOf,
} from "@loomwork/llm";

// A Gemini provider with JSON mode. Loom's own GeminiProvider doesn't set
// generationConfig.responseMimeType (its buildBody is private), so this is the
// same fetch-based mapping with `responseMimeType: "application/json"` forced —
// every call in this app expects structured JSON back.
//
// Rate-limit handling (429/503): retries in-provider honoring the server's
// `Retry-After` header or the body's `retryDelay`, with exponential backoff and
// a bounded total wait. This keeps transient per-minute limits self-healing
// without hammering. A persistent quota exhaustion throws LlmQuotaError, which
// is marked non-retryable so the outer retry middleware doesn't pile on and the
// FallbackProvider can take over.

export interface GeminiJsonProviderConfig {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  /** Max retry attempts on 429/503. Default 3. */
  maxRetries?: number;
  /** Cap the total time spent waiting across retries (ms). Default 30_000. */
  maxTotalWaitMs?: number;
  /** Per-attempt request deadline (ms) — bounds a stalled connection. Default 60_000. */
  requestTimeoutMs?: number;
  /**
   * Cap the model's "thinking" token budget (Gemini 2.5/3.x thinking models),
   * injected as `generationConfig.thinkingConfig.thinkingBudget`. Tokens; flash
   * range ~0–24576, `-1` = dynamic (the un-capped default). Undefined leaves the
   * field off entirely (model default dynamic thinking). Ignored for non-thinking
   * models (Gemini rejects `thinkingConfig` there). The dominant latency lever for
   * the ReAct agent — capped, not zeroed, to keep reasoning accuracy. */
  thinkingBudget?: number;
  /**
   * Override the declared modalities (`{}` = text only). Default: an ALLOWLIST by
   * model family, and nothing at all on a non-default `baseUrl` (the model id says
   * nothing about what is behind a mock/proxy) — loom's rule for its own providers.
   */
  capabilities?: LlmCapabilities;
}

/** Media types Gemini's `inlineData` takes, declared only for families known to take media. */
const GEMINI_CAPABILITIES: LlmCapabilities = {
  image: ["image/png", "image/jpeg", "image/webp", "image/heic", "image/heif"],
  audio: ["audio/wav", "audio/mp3", "audio/mpeg", "audio/aac", "audio/ogg", "audio/flac"],
  file: ["application/pdf", "text/plain"],
};
/** Gemini 1.5 and later, and the `-latest` aliases. Anything else is text only. */
const GEMINI_MEDIA_MODELS = [/^gemini-(1\.5|[2-9])/, /^gemini-(flash|pro)(-lite)?-latest$/];
const GEMINI_DEFAULT_URL = "https://generativelanguage.googleapis.com";

const inlineBlock = (p: LlmMediaPart): Record<string, unknown> => ({
  inlineData: { mimeType: p.mediaType, data: inlineData(p) },
});

/**
 * Loom messages -> Gemini `contents`. Content is `string | parts` (loom R5): a parts
 * message must be walked, never stringified. Text and media (inline bytes) map to
 * `text` / `inlineData`; `tool_use` / `tool_result` map to `functionCall` /
 * `functionResponse` (matched by NAME, recovered from the earlier `tool_use`).
 * Untrusted media is bracketed with the same fence tags as untrusted text.
 * Exported for tests.
 */
export function mapContents(messages: readonly LlmMessage[]): Record<string, unknown>[] {
  const names = new Map<string, string>();
  const out: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const role = m.role === "assistant" ? "model" : "user";
    if (typeof m.content === "string") {
      out.push({ role, parts: [{ text: m.content }] });
      continue;
    }
    const parts: Record<string, unknown>[] = [];
    const trailing: Record<string, unknown>[] = [];
    for (const p of fenceUntrustedMedia(m.content)) {
      switch (p.type) {
        case "text":
          parts.push({ text: p.text });
          break;
        case "image":
        case "audio":
        case "file":
          parts.push(inlineBlock(p));
          break;
        case "tool_use":
          names.set(p.id, p.name);
          parts.push({ functionCall: { name: p.name, args: p.input ?? {} } });
          break;
        case "tool_result": {
          const items: LlmResultPart[] =
            typeof p.content === "string" ? [{ type: "text", text: p.content }] : p.content;
          const text = items.flatMap((r) => (r.type === "text" ? [r.text] : [])).join("\n");
          parts.push({
            functionResponse: {
              name: names.get(p.toolUseId) ?? p.toolUseId,
              response: p.isError === true ? { error: text } : { output: text },
            },
          });
          for (const r of items) {
            if (r.type === "text") continue;
            for (const q of fenceUntrustedMedia<LlmResultPart>([r])) {
              trailing.push(q.type === "text" ? { text: q.text } : inlineBlock(q));
            }
          }
          break;
        }
      }
    }
    out.push({ role, parts: [...parts, ...trailing] });
  }
  return out;
}

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
}

interface GeminiResponse {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    // Thinking models report reasoning tokens separately — the direct readout of
    // whether the thinking-budget cap is biting (should trend toward the budget).
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
}

/** Thrown when Gemini is rate-limited/quota-exhausted after backoff. */
export class LlmQuotaError extends Error {
  /** Signals the retry middleware NOT to retry (backoff already happened). */
  readonly noRetry = true;
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "LlmQuotaError";
  }
}

/** Thrown when a single Gemini request exceeds its deadline. noRetry so the
 * middleware doesn't pile on and (via isQuotaError) the FallbackProvider degrades
 * to offline — a hung upstream is exactly when the offline path should take over. */
export class LlmTimeoutError extends Error {
  readonly noRetry = true;
  constructor(message: string) {
    super(message);
    this.name = "LlmTimeoutError";
  }
}

export function isQuotaError(err: unknown): boolean {
  return err instanceof LlmQuotaError || (err as { noRetry?: boolean })?.noRetry === true;
}

/**
 * A non-retryable HTTP answer from the model API: a 3xx, or a 4xx that asking
 * again cannot fix (same request, same endpoint, same answer), so the retry
 * middleware skips it. NOT included: 429 (the provider already backed off on it),
 * and the 4xx that ARE transient: 408 (request timeout), 409 (Google's ABORTED,
 * which Google documents as retry-able) and 499 (Google's CANCELLED).
 */
export function isClientHttpError(err: unknown): boolean {
  return err instanceof LlmHttpError && err.status < 500 && !TRANSIENT_4XX.has(err.status);
}

const TRANSIENT_4XX = new Set([408, 409, 429, 499]);

const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";

/** A Google error code is an enum: upper-snake ASCII. Anything else is not echoed. */
const GOOGLE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The fixed codes in a Gemini error body: `error.status` (e.g. INVALID_ARGUMENT,
 * NOT_FOUND) and every `google.rpc.ErrorInfo.reason` (e.g. API_KEY_INVALID).
 * Enum values, never prompt text, and each one is checked against GOOGLE_CODE
 * before it is returned, so a body that put free text in those fields leaks
 * nothing. The free-text `error.message` is never read.
 */
export function googleCodesOf(body: string): { status?: string; reasons: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { reasons: [] };
  }
  const error = (parsed as { error?: { status?: unknown; details?: unknown } } | null)?.error;
  const code = (v: unknown): v is string => typeof v === "string" && GOOGLE_CODE.test(v);
  const reasons = Array.isArray(error?.details)
    ? error.details
        .filter(
          (d): d is { reason?: unknown } =>
            typeof d === "object" &&
            d !== null &&
            (d as { "@type"?: unknown })["@type"] === ERROR_INFO_TYPE
        )
        .map((d) => d.reason)
        .filter(code)
    : [];
  return { ...(code(error?.status) && { status: error.status }), reasons };
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      },
      { once: true }
    );
  });

/** Parse Retry-After (seconds or HTTP date) and the body's retryDelay ("5s"). */
function retryDelayMs(headerVal: string | null, body: string): number | undefined {
  if (headerVal) {
    const secs = Number(headerVal);
    if (Number.isFinite(secs)) return secs * 1000;
    const date = Date.parse(headerVal);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  // Google returns { error: { details: [{ "@type": "...RetryInfo", retryDelay: "8s" }] } }
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  if (m) return Number(m[1]) * 1000;
  return undefined;
}

export class GeminiJsonProvider implements LlmProvider {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly maxTotalWaitMs: number;
  private readonly requestTimeoutMs: number;
  private readonly thinkingBudget: number | undefined;
  readonly capabilities: LlmCapabilities;

  constructor(config: GeminiJsonProviderConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
    this.model = config.model ?? process.env.GENUI_GEMINI_MODEL ?? "gemini-2.5-flash";
    // GENUI_GEMINI_BASE_URL: test/dev override (e.g. a scripted mock server).
    this.baseUrl =
      config.baseUrl ??
      process.env.GENUI_GEMINI_BASE_URL ??
      "https://generativelanguage.googleapis.com";
    this.maxRetries = config.maxRetries ?? 3;
    this.maxTotalWaitMs = config.maxTotalWaitMs ?? 30_000;
    this.requestTimeoutMs =
      config.requestTimeoutMs ?? Number(process.env.GENUI_LLM_TIMEOUT_MS ?? 60_000);
    this.thinkingBudget = config.thinkingBudget;
    this.capabilities =
      config.capabilities ??
      (this.baseUrl === GEMINI_DEFAULT_URL && GEMINI_MEDIA_MODELS.some((re) => re.test(this.model))
        ? GEMINI_CAPABILITIES
        : {});
  }

  get modelName(): string {
    return this.model;
  }

  /** Whether this model accepts `generationConfig.thinkingConfig` — the Gemini
   * 2.5/3.x "thinking" families. A non-thinking model rejects the field, so the
   * budget is only injected when the id matches one of these. */
  private supportsThinking(): boolean {
    return /(?:^|[^0-9])(?:2\.5|3[.-])/.test(this.model);
  }

  hasKey(): boolean {
    return this.apiKey.length > 0;
  }

  /**
   * The request body, shared by `complete` and `stream`.
   *
   * Extracted rather than duplicated because the two calls MUST send the same
   * body: loom's R8 parity contract requires a streamed result to equal the
   * completed one, and two hand-maintained copies of this construction is exactly
   * how that stops being true (a `thinkingConfig` added to one, a temperature
   * default changed in the other).
   */
  private buildBody(request: LlmRequest): string {
    // Refuse a modality this model/endpoint did not declare, before any network call.
    assertRequestSupported(request, this.capabilities, "GeminiJsonProvider");
    const systemText = [
      ...request.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)),
      ...(request.system !== undefined ? [request.system] : []),
    ].join("\n\n");
    const contents = mapContents(request.messages);
    // Tool-calling mode: when the caller supplies tools (the ReAct agent path),
    // Gemini rejects generationConfig.responseMimeType:"application/json" together
    // with functionDeclarations — the two are mutually exclusive. So the tool
    // branch drops JSON mode and advertises the tools; the no-tools branch is the
    // structured-JSON path every existing single-shot effect depends on.
    const useTools = (request.tools?.length ?? 0) > 0;
    const bodyJson = JSON.stringify({
      contents,
      ...(systemText.length > 0 && { systemInstruction: { parts: [{ text: systemText }] } }),
      ...(useTools && {
        tools: [
          {
            functionDeclarations: (request.tools ?? []).map((t) => ({
              name: t.name,
              description: t.description,
              // `parametersJsonSchema`, not `parameters`: `parameters` is an OpenAPI-subset
              // field that has rejected `additionalProperties` (which loom emits for the
              // agent tools' strict Zod objects) with a 400. `parametersJsonSchema` takes
              // full JSON Schema; loom's own GeminiProvider made the same move (loom
              // 338a2978).
              parametersJsonSchema: t.inputSchema,
            })),
          },
        ],
      }),
      generationConfig: {
        ...(useTools ? {} : { responseMimeType: "application/json" }),
        temperature: request.temperature ?? 0.2,
        maxOutputTokens: request.maxTokens ?? 16384,
        // Cap "thinking" tokens on thinking models — the dominant agent latency
        // lever. Omitted when unset (model default) or unsupported. NOT
        // `includeThoughts`: this provider joins all part.text into `content`, so
        // returned thoughts would pollute the parsed answer.
        ...(this.thinkingBudget !== undefined &&
          this.supportsThinking() && {
            thinkingConfig: { thinkingBudget: this.thinkingBudget },
          }),
      },
    });
    return bodyJson;
  }

  /**
   * Gemini's response shape → loom's `LlmResponse`. Shared with `stream`, which
   * assembles an equivalent object from accumulated chunks, so the projection
   * rules (synthesized tool-call ids, the stopReason ladder, thoughts folded into
   * output tokens) live in one place and cannot drift between the two paths.
   */
  private project(
    parts: GeminiPart[],
    finishReason: string | undefined,
    usage: GeminiResponse["usageMetadata"]
  ): LlmResponse {
    const content = parts.map((p) => p.text ?? "").join("");
    // Gemini has no per-call tool-use id; synthesize a deterministic one
    // (name + index) so replay stays stable and the ReAct loop can correlate
    // each tool result back to its call.
    const toolCalls: LlmToolCall[] = parts
      .filter(
        (p): p is GeminiPart & { functionCall: NonNullable<GeminiPart["functionCall"]> } =>
          p.functionCall !== undefined
      )
      .map((p, i) => ({
        id: `${p.functionCall.name}-${i}`,
        name: p.functionCall.name,
        input: p.functionCall.args ?? {},
      }));
    // functionCall parts signal tool_use even though Gemini reports STOP.
    const stopReason: LlmResponse["stopReason"] =
      toolCalls.length > 0 ? "tool_use" : finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn";
    return {
      content,
      ...(toolCalls.length > 0 && { toolCalls }),
      stopReason,
      ...(usage !== undefined && {
        usage: {
          inputTokens: usage.promptTokenCount ?? 0,
          // Fold thinking-model reasoning tokens into output so input+output is
          // the TRUE billed total (Gemini reports thoughts separately from
          // candidates); otherwise a thinking model's total is undercounted.
          outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
        },
      }),
    };
  }

  /**
   * POST to `path` with the shared body, applying the retry/backoff policy.
   *
   * Extracted so `complete` and `stream` retry IDENTICALLY. Streaming can afford
   * the same policy for a precise reason: every retryable condition here is an
   * HTTP STATUS, decided before a single byte of the body is read, so a retry can
   * never duplicate or discard output a caller has already seen. That is what
   * makes it safe — not that streaming is somehow special.
   *
   * Returns a Response that is `ok`; anything else has already thrown.
   */
  private async fetchWithRetry(path: string, request: LlmRequest): Promise<Response> {
    if (!this.hasKey()) {
      throw new LlmQuotaError(
        "GEMINI_API_KEY is not set — live generation needs a Gemini key in .env",
        401
      );
    }
    const bodyJson = this.buildBody(request);
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      // Per-attempt deadline: without it, a connection that's accepted then
      // stalls hangs the flow (and its checked-out resources) indefinitely.
      const timeout = AbortSignal.timeout(this.requestTimeoutMs);
      const signal =
        request.signal !== undefined ? AbortSignal.any([request.signal, timeout]) : timeout;
      let resp: Response;
      try {
        resp = await fetch(`${this.baseUrl}/v1beta/models/${this.model}:${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
          body: bodyJson,
          signal,
        });
      } catch (err) {
        // Genuine caller cancellation propagates; our own timeout becomes a
        // noRetry error so the FallbackProvider degrades to offline.
        if (request.signal?.aborted) throw err;
        if (timeout.aborted) {
          throw new LlmTimeoutError(`Gemini request exceeded ${this.requestTimeoutMs}ms`);
        }
        throw err;
      }

      if (resp.ok) return resp;

      // Cut to 16 KB: enough for Google's error JSON (googleCodesOf parses it) and
      // the retry hint. The read itself is bounded only in TIME (requestTimeoutMs),
      // not memory: `text()` buffers the whole body before the slice.
      const text = (await resp.text()).slice(0, 16_384);
      const retryable = resp.status === 429 || resp.status === 503;
      if (!retryable) {
        // loom's typed HTTP error, NOT the body: an error body can echo the prompt,
        // and an Error message ends up in logs and the event log (STEP_FAILED).
        // What IS kept is Google's fixed codes (`error.status`, ErrorInfo
        // `reason`): enum values, never prompt text, and the only clue an
        // operator has for "model not found" vs "bad key" vs "region".
        // `kind: "auth"` (401/403 are set by the constructor; Google answers a bad
        // key with a 400 naming API_KEY_INVALID) is loom's classification of a
        // refused credential. A failed MODEL call already ends an agentLoop$ turn
        // whatever its kind, so in genUI today it is metadata, not a behaviour switch.
        const codes = googleCodesOf(text);
        const err = new LlmHttpError(
          "gemini",
          resp.status,
          codes.reasons.includes("API_KEY_INVALID") ? "auth" : undefined
        );
        const shown = [codes.status, ...codes.reasons].filter((c) => c !== undefined);
        if (shown.length > 0) err.message += ` (${shown.join(", ")})`;
        throw err;
      }

      // Backoff: prefer the server's own hint, else exponential (1s,2s,4s…),
      // capped, and bounded by the total-wait budget. A hint larger than the
      // whole budget signals a hard quota window (per-day cap) — don't wait it
      // out; fail fast so the FallbackProvider takes over immediately.
      const hinted = retryDelayMs(resp.headers.get("retry-after"), text);
      const backoff = Math.min(hinted ?? 1000 * 2 ** attempt, 15_000);
      const hardWindow = hinted !== undefined && hinted > this.maxTotalWaitMs;
      if (hardWindow || attempt >= this.maxRetries || waited + backoff > this.maxTotalWaitMs) {
        throw new LlmQuotaError(
          `Gemini rate-limited (HTTP ${resp.status}) after ${attempt + 1} attempt(s): ${text.slice(0, 300)}`,
          resp.status
        );
      }
      waited += backoff;
      await sleep(backoff, request.signal);
    }
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const t0 = performance.now();
    const resp = await this.fetchWithRetry("generateContent", request);
    const data = (await resp.json()) as GeminiResponse;
    // Opt-in latency/token instrumentation (GENUI_LLM_TIMING=1). Isolates the
    // model round-trip and surfaces `thoughtsTokens` — the direct readout of
    // whether the thinking-budget cap is biting.
    if (process.env.GENUI_LLM_TIMING === "1") {
      const u = data.usageMetadata;
      console.log(
        `[llm] ${this.model} ${(request.tools?.length ?? 0) > 0 ? "agent" : "single"} ${Math.round(
          performance.now() - t0
        )}ms prompt=${u?.promptTokenCount ?? 0} out=${u?.candidatesTokenCount ?? 0} thoughts=${
          u?.thoughtsTokenCount ?? 0
        } budget=${this.thinkingBudget ?? "dynamic"}`
      );
    }
    const candidate = data.candidates?.[0];
    return this.project(
      candidate?.content?.parts ?? [],
      candidate?.finishReason,
      data.usageMetadata
    );
  }

  /**
   * The same turn, streamed (loom R9) — `:streamGenerateContent?alt=sse`.
   *
   * WHAT THIS BUYS, since the outcome is identical by loom's R8 parity contract
   * and every genUI effect parses JSON rather than showing prose to a human:
   *   • K8.4. `streamTokenBudget` can sever a generation WHILE it generates.
   *     `maxOutputTokens` already caps a single call, but it cannot see what a
   *     retry has already spent; the guard reads `ctx.resources` and so bounds the
   *     CUMULATIVE spend of a step across its attempts.
   *   • R6. An aborted turn keeps the text produced so far. On `complete` an abort
   *     throws with the response body unread, so there is nothing to hand back.
   *
   * Retries on 429/503 exactly as `complete` does, through the shared
   * `fetchWithRetry`. Worth stating because the instinct is that a stream cannot
   * safely retry: it can here, because every retryable condition is an HTTP
   * status decided before the body is read, so no delta has reached the caller
   * yet. Enabling streaming therefore costs no rate-limit resilience — which it
   * would have, had the two paths kept separate loops.
   */
  async *stream(request: LlmRequest): AsyncIterable<LlmStreamChunk> {
    const resp = await this.fetchWithRetry("streamGenerateContent?alt=sse", request);
    if (resp.body === null) throw new Error("Gemini stream returned no body");

    // Accumulated across the whole stream so the terminal chunk can be projected
    // by exactly the same code `complete` uses — that shared projection is what
    // makes the parity contract hold rather than merely be asserted.
    const parts: GeminiPart[] = [];
    let finishReason: string | undefined;
    let usage: GeminiResponse["usageMetadata"];

    for await (const event of sseEvents(resp.body, request.signal)) {
      let data: GeminiResponse;
      try {
        data = JSON.parse(event) as GeminiResponse;
      } catch {
        continue; // a keep-alive or a comment frame, not a candidate
      }
      const candidate = data.candidates?.[0];
      if (candidate?.finishReason !== undefined) finishReason = candidate.finishReason;
      // Gemini reports usage cumulatively; the last one seen is the total.
      if (data.usageMetadata !== undefined) usage = data.usageMetadata;
      for (const part of candidate?.content?.parts ?? []) {
        parts.push(part);
        // Only text is a DELTA. A functionCall part carries no text, and emitting
        // one as a delta would put JSON that the model did not write into the
        // assembled content — breaking parity with `complete`, which joins
        // `part.text` alone.
        if (part.text !== undefined && part.text.length > 0) {
          yield { delta: part.text, done: false };
        }
      }
    }

    const projected = this.project(parts, finishReason, usage);
    // Exactly one terminal chunk, carrying the fields a ReAct loop branches on.
    // Without them a stream could deliver prose and nothing else, turning a
    // tool-using turn into a text answer.
    yield {
      delta: "",
      done: true,
      ...(projected.toolCalls !== undefined && { toolCalls: projected.toolCalls }),
      ...(projected.stopReason !== undefined && { stopReason: projected.stopReason }),
      ...(projected.usage !== undefined && { usage: projected.usage }),
    };
  }

  /**
   * Multimodal one-shot: send an image plus a text instruction and get JSON back.
   * The loom LlmProvider abstraction is text-only, so screenshot ingestion calls
   * this directly. Single attempt + request timeout (screenshots are a rare
   * authoring action); a failure throws and the caller falls back to a sketch.
   */
  async completeVision(input: {
    imageBase64: string;
    mimeType: string;
    prompt: string;
    system: string;
  }): Promise<LlmResponse> {
    if (!this.hasKey()) throw new LlmTimeoutError("GEMINI_API_KEY is not set — vision needs a key");
    const body = JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [
            { inline_data: { mime_type: input.mimeType, data: input.imageBase64 } },
            { text: input.prompt },
          ],
        },
      ],
      systemInstruction: { parts: [{ text: input.system }] },
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.2,
        maxOutputTokens: 8192,
      },
    });
    const resp = await fetch(`${this.baseUrl}/v1beta/models/${this.model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
      body,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!resp.ok)
      throw new LlmQuotaError(
        `Gemini vision HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`,
        resp.status
      );
    const data = (await resp.json()) as GeminiResponse;
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    return {
      content: parts.map((p) => p.text ?? "").join(""),
      stopReason: "end_turn",
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  }
}

/**
 * Yield the `data:` payload of each SSE frame from a byte stream.
 *
 * Frames are separated by a blank line and a single frame may carry several
 * `data:` lines, which the spec joins with a newline. Written as its own reader
 * rather than inlined because the subtle part is the BUFFER: a JSON object is
 * routinely split across TCP reads, so parsing per-read rather than per-frame
 * produces intermittent syntax errors under exactly the load that makes them
 * hardest to reproduce.
 */
async function* sseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  /** Yield every COMPLETE frame in the buffer, leaving any partial tail behind. */
  function* drain(flush: boolean): Generator<string> {
    for (;;) {
      const sep = buffer.indexOf("\n\n");
      if (sep === -1) break;
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const payload = framePayload(frame);
      if (payload !== undefined) yield payload;
    }
    // End of stream: the last frame is not always followed by a blank line, and
    // dropping it silently loses the terminal chunk — the one carrying
    // stopReason/usage/toolCalls.
    if (flush && buffer.trim().length > 0) {
      const payload = framePayload(buffer);
      buffer = "";
      if (payload !== undefined) yield payload;
    }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (signal?.aborted === true) throw signal.reason ?? new Error("aborted");
      // Normalise CRLF on the way in. SSE permits CRLF line endings and Gemini
      // uses them, so a raw `indexOf("\n\n")` finds NOTHING in a real response:
      // "\r\n\r\n" has a \r between the newlines. That produced a stream which
      // yielded zero deltas and an empty terminal chunk — against a mock written
      // with "\n\n" it passed, and only a live call showed it.
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      yield* drain(false);
    }
    buffer += decoder.decode();
    yield* drain(true);
  } finally {
    // Releasing matters on the abort path: an un-released reader keeps the socket
    // checked out, so a severed generation would leak a connection per call.
    reader.releaseLock();
  }
}

/** The joined `data:` payload of one frame, or undefined when it carries none. */
function framePayload(frame: string): string | undefined {
  const payload = frame
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trimStart())
    .join("\n");
  return payload.length > 0 && payload !== "[DONE]" ? payload : undefined;
}
