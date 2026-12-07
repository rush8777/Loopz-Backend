import { googleTextBody, googleTextChunk, readTextStream, type TextDelta } from "./textStream.js";
import { type AiAgentInput, type AiGenerateInput, type AiGenerateResult, type AiProvider } from "./types.js";
import { googleAgentTurn } from "./googleAgent.js";

/** Google AI Studio / Gemini Developer API provider authenticated with an API key. */
export class GeminiApiProvider implements AiProvider {
  readonly name = "gemini" as const;

  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  agentTurn(input: AiAgentInput) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    return googleAgentTurn(this.name, this.model, this.fetcher, endpoint, { "x-goog-api-key": this.apiKey }, input);
  }

  async streamText(input: AiGenerateInput, onDelta: TextDelta): Promise<AiGenerateResult> {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`;
    const headers = { "content-type": "application/json", "x-goog-api-key": this.apiKey };
    const response = await this.fetcher(endpoint, { method: "POST", headers, body: googleTextBody(input), signal: input.signal });
    return readTextStream(response, this.name, this.model, googleTextChunk, onDelta);
  }

  async generate(input: AiGenerateInput): Promise<AiGenerateResult> {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    const request: RequestInit = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: input.system }] },
        contents: [{ role: "user", parts: [{ text: input.prompt }, ...(input.image ? [{ inlineData: input.image }] : [])] }],
        generationConfig: {
          responseMimeType: "application/json",
          maxOutputTokens: input.maxOutputTokens ?? 1800,
          temperature: 0.2,
        },
      }),
      signal: input.signal,
    };

    let response: Response | undefined; let httpAttempts = 0;
    const maxAttempts = Math.min(input.maxHttpAttempts ?? 3, 3);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      httpAttempts = attempt + 1;
      response = await this.fetcher(endpoint, request);
      if (response.ok) break;
      if (![429, 500, 502, 503, 504].includes(response.status) || attempt === maxAttempts - 1) {
        throw new Error(`gemini_http_${response.status}`);
      }
      await wait(400 * 2 ** attempt, input.signal);
    }
    if (!response?.ok) throw new Error(`gemini_http_${response?.status ?? "unknown"}`);

    const body = await response.json() as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    const length = body.candidates?.[0]?.finishReason === "MAX_TOKENS";
    const text = body.candidates?.[0]?.content?.parts?.map(part => part.text ?? "").join("") ?? "";
    if (!text && !length) throw new Error("gemini_empty_response");

    return {
      text,
      ...(length && { finishReason: "length" as const }),
      provider: this.name,
      model: this.model,
      usage: {
        promptTokens: body.usageMetadata?.promptTokenCount ?? 0,
        completionTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
        totalTokens: body.usageMetadata?.totalTokenCount ?? 0,
      },
      httpAttempts,
    };
  }
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError")); return; }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
