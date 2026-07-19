import type { LlmProvider, LlmRequest, LlmResponse } from "@loom/llm";

// A Gemini provider with JSON mode. Loom's own GeminiProvider doesn't set
// generationConfig.responseMimeType (its buildBody is private), so this is the
// same fetch-based mapping with `responseMimeType: "application/json"` forced —
// every call in this app expects structured JSON back.

export interface GeminiJsonProviderConfig {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

export class GeminiJsonProvider implements LlmProvider {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;

  constructor(config: GeminiJsonProviderConfig = {}) {
    this.apiKey = config.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
    this.model = config.model ?? process.env.GENUI_GEMINI_MODEL ?? "gemini-2.5-flash";
    // GENUI_GEMINI_BASE_URL: test/dev override (e.g. a scripted mock server).
    this.baseUrl =
      config.baseUrl ?? process.env.GENUI_GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com";
  }

  get modelName(): string {
    return this.model;
  }

  hasKey(): boolean {
    return this.apiKey.length > 0;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    if (!this.hasKey()) {
      throw new Error(
        "GEMINI_API_KEY is not set — live generation requires a Gemini key in .env (saved dashboards still hydrate LLM-free)"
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

    const resp = await fetch(`${this.baseUrl}/v1beta/models/${this.model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
      body: JSON.stringify({
        contents,
        ...(systemText.length > 0 && { systemInstruction: { parts: [{ text: systemText }] } }),
        generationConfig: {
          responseMimeType: "application/json",
          temperature: request.temperature ?? 0.2,
          maxOutputTokens: request.maxTokens ?? 16384,
        },
      }),
      ...(request.signal !== undefined && { signal: request.signal }),
    });
    if (!resp.ok) {
      throw new Error(`Gemini API error ${resp.status}: ${(await resp.text()).slice(0, 2000)}`);
    }
    const data = (await resp.json()) as GeminiResponse;
    const candidate = data.candidates?.[0];
    const content = (candidate?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    return {
      content,
      stopReason: candidate?.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn",
      ...(data.usageMetadata !== undefined && {
        usage: {
          inputTokens: data.usageMetadata.promptTokenCount ?? 0,
          outputTokens: data.usageMetadata.candidatesTokenCount ?? 0,
        },
      }),
    };
  }
}
