import { googleTextBody, googleTextChunk, readTextStream, type TextDelta } from "./textStream.js";
import { GoogleAuth } from "google-auth-library";
import { AiAgentProviderError, type AiAgentInput, type AiGenerateInput, type AiGenerateResult, type AiProvider } from "./types.js";
import { googleAgentTurn } from "./googleAgent.js";

export class VertexAiProvider implements AiProvider {
  readonly name = "vertex" as const;
  private readonly auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });

  constructor(
    readonly model: string,
    private readonly project: string,
    private readonly location: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async agentTurn(input: AiAgentInput) {
    const token = await this.auth.getClient().then(client => client.getAccessToken()).catch(() => null);
    input.signal.throwIfAborted();
    if (!token?.token) throw new AiAgentProviderError("credentials");
    const host = this.location === "global" ? "aiplatform.googleapis.com" : `${this.location}-aiplatform.googleapis.com`;
    const endpoint = `https://${host}/v1/projects/${encodeURIComponent(this.project)}/locations/${encodeURIComponent(this.location)}/publishers/google/models/${encodeURIComponent(this.model)}:generateContent`;
    return googleAgentTurn(this.name, this.model, this.fetcher, endpoint, { authorization: `Bearer ${token.token}` }, input);
  }

  async streamText(input: AiGenerateInput, onDelta: TextDelta): Promise<AiGenerateResult> {
    const client = await this.auth.getClient();
    const token = await client.getAccessToken();
    if (!token.token) throw new Error("vertex_missing_access_token");
    const endpoint = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${encodeURIComponent(this.project)}/locations/${encodeURIComponent(this.location)}/publishers/google/models/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`;
    const headers = { authorization: `Bearer ${token.token}`, "content-type": "application/json" };
    const response = await this.fetcher(endpoint, { method: "POST", headers, body: googleTextBody(input), signal: input.signal });
    return readTextStream(response, this.name, this.model, googleTextChunk, onDelta);
  }

  async generate(input: AiGenerateInput): Promise<AiGenerateResult> {
    const client = await this.auth.getClient();
    const token = await client.getAccessToken();
    if (!token.token) throw new Error("vertex_missing_access_token");
    const endpoint = `https://${this.location}-aiplatform.googleapis.com/v1/projects/${encodeURIComponent(this.project)}/locations/${encodeURIComponent(this.location)}/publishers/google/models/${encodeURIComponent(this.model)}:generateContent`;
    const response = await this.fetcher(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: input.system }] },
        contents: [{ role: "user", parts: [{ text: input.prompt }, ...(input.image ? [{ inlineData: input.image }] : [])] }],
        generationConfig: { responseMimeType: "application/json", maxOutputTokens: input.maxOutputTokens ?? 1800, temperature: 0.2 },
      }),
      signal: input.signal,
    });
    if (!response.ok) throw new Error(`vertex_http_${response.status}`);
    const body = await response.json() as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    const length = body.candidates?.[0]?.finishReason === "MAX_TOKENS";
    const text = body.candidates?.[0]?.content?.parts?.map(part => part.text ?? "").join("") ?? "";
    if (!text && !length) throw new Error("vertex_empty_response");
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
      httpAttempts: 1,
    };
  }
}
