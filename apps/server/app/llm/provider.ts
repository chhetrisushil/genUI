import type { LlmProvider, LlmRequest, LlmResponse, LlmToolCall } from "@loom/llm";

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

  async complete(request: LlmRequest): Promise<LlmResponse> {
    if (!this.hasKey()) {
      throw new LlmQuotaError(
        "GEMINI_API_KEY is not set — live generation needs a Gemini key in .env",
        401
      );
    }
    const systemText = [
      ...request.messages.filter((m) => m.role === "system").map((m) => m.content),
      ...(request.system !== undefined ? [request.system] : []),
    ].join("\n\n");
    const contents = request.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));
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
              parameters: t.inputSchema,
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

    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      // Per-attempt deadline: without it, a connection that's accepted then
      // stalls hangs the flow (and its checked-out resources) indefinitely.
      const timeout = AbortSignal.timeout(this.requestTimeoutMs);
      const signal =
        request.signal !== undefined ? AbortSignal.any([request.signal, timeout]) : timeout;
      const t0 = performance.now();
      let resp: Response;
      try {
        resp = await fetch(`${this.baseUrl}/v1beta/models/${this.model}:generateContent`, {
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

      if (resp.ok) {
        const data = (await resp.json()) as GeminiResponse;
        // Opt-in latency/token instrumentation (GENUI_LLM_TIMING=1). Isolates the
        // model round-trip and surfaces `thoughtsTokens` — the direct readout of
        // whether the thinking-budget cap is biting.
        if (process.env.GENUI_LLM_TIMING === "1") {
          const u = data.usageMetadata;
          console.log(
            `[llm] ${this.model} ${useTools ? "agent" : "single"} ${Math.round(
              performance.now() - t0
            )}ms prompt=${u?.promptTokenCount ?? 0} out=${u?.candidatesTokenCount ?? 0} thoughts=${
              u?.thoughtsTokenCount ?? 0
            } budget=${this.thinkingBudget ?? "dynamic"}`
          );
        }
        const candidate = data.candidates?.[0];
        const parts = candidate?.content?.parts ?? [];
        const content = parts.map((p) => p.text ?? "").join("");
        // Gemini has no per-call tool-use id; synthesize a deterministic one
        // (name + index) so replay stays stable and AgentRunner can correlate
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
          toolCalls.length > 0
            ? "tool_use"
            : candidate?.finishReason === "MAX_TOKENS"
              ? "max_tokens"
              : "end_turn";
        return {
          content,
          ...(toolCalls.length > 0 && { toolCalls }),
          stopReason,
          ...(data.usageMetadata !== undefined && {
            usage: {
              inputTokens: data.usageMetadata.promptTokenCount ?? 0,
              // Fold thinking-model reasoning tokens into output so input+output is
              // the TRUE billed total (Gemini reports thoughts separately from
              // candidates); otherwise a thinking model's total is undercounted.
              outputTokens:
                (data.usageMetadata.candidatesTokenCount ?? 0) +
                (data.usageMetadata.thoughtsTokenCount ?? 0),
            },
          }),
        };
      }

      const text = (await resp.text()).slice(0, 2000);
      const retryable = resp.status === 429 || resp.status === 503;
      if (!retryable) {
        throw new Error(`Gemini API error ${resp.status}: ${text}`);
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
