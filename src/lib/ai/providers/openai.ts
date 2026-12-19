import { readTextStream, type TextDelta } from "./textStream.js";
import { z } from "zod";
import { agentHttp, providerTokens, uniqueCalls } from "./agentHttp.js";
import { AiAgentProviderError, type AiAgentInput, type AiAgentResult, type AiGenerateInput, type AiGenerateResult, type AiProvider } from "./types.js";

const nativeCall = z.object({ id: z.string().min(1), type: z.literal("function"),
  function: z.object({ name: z.string().min(1), arguments: z.string() }) });
const agentReply = z.object({
  choices: z.array(z.object({ finish_reason: z.string(), message: z.object({
    content: z.string().nullish(), tool_calls: z.array(nativeCall).optional(), refusal: z.string().nullish(),
  }) })).min(1),
  usage: z.object({ prompt_tokens: z.unknown(), completion_tokens: z.unknown(), total_tokens: z.unknown(),
    prompt_tokens_details: z.object({ cached_tokens: z.unknown() }).optional() }).optional(),
});

type OpenAiErrorBody = {
  error?: { code?: string | null; type?: string | null; message?: string | null };
};

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const MAX_INTERACTIVE_RETRY_DELAY_MS = 30_000;

export class OpenAiProviderError extends Error {
  readonly name = "OpenAiProviderError";

  constructor(readonly code: string, message: string, readonly retryable: boolean) {
    super(message);
  }
}

export class OpenAiProvider implements AiProvider {
  readonly name = "openai" as const;
  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly reasoningEffort: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" = "none",
    private readonly fetcher: typeof fetch = fetch,
    private readonly sleeper: (milliseconds: number, signal?: AbortSignal) => Promise<void> = wait,
  ) {}

  private get requestReasoningEffort() {
    const isGpt5Mini = /^gpt-5-mini(?:-\d{4}-\d{2}-\d{2})?$/.test(this.model);
    return isGpt5Mini && this.reasoningEffort === "none" ? "minimal" : this.reasoningEffort;
  }

  async agentTurn(input: AiAgentInput): Promise<AiAgentResult> {
    const messages = [{ role: "system", content: input.system }];
    const transcript = input.messages.flatMap<object>(message => {
      if (message.role === "user") return [{ role: "user", content: message.text }];
      if (message.role === "assistant") return [{ role: "assistant", content: message.text || null,
        ...(message.calls.length && { tool_calls: message.native }) }];
      return message.results.map(({ call, result }) => ({
        role: "tool", tool_call_id: call.id, content: JSON.stringify(result),
      }));
    });
    const parsed = agentReply.safeParse(await agentHttp(this.fetcher, "https://api.openai.com/v1/chat/completions",
      { authorization: `Bearer ${this.apiKey}` }, {
        model: this.model, messages: [...messages, ...transcript],
        ...(/^(?:gpt-5|o[134])/.test(this.model) && { reasoning_effort: this.requestReasoningEffort }),
        ...(/^gpt-6(?:\.|-)/.test(this.model) && { reasoning_effort: "none" }),
        max_completion_tokens: input.maxOutputTokens,
        ...(input.tools.length && { tools: input.tools.map(tool => ({ type: "function", function: tool })),
          tool_choice: input.finalOnly ? "none" : "auto" }),
        response_format: { type: "json_object" },
      }, input));
    if (!parsed.success) throw new AiAgentProviderError("invalid_response");
    const { message, finish_reason } = parsed.data.choices[0];
    const calls = (message.tool_calls ?? []).map(call => {
      let args: unknown;
      try { args = JSON.parse(call.function.arguments); } catch { /* The registry returns a typed error for malformed arguments. */ }
      return { id: call.id, name: call.function.name, arguments: args };
    });
    uniqueCalls(calls.map(call => call.id));
    const usage = parsed.data.usage;
    return {
      provider: this.name, model: this.model, text: message.content ?? "", calls, native: message.tool_calls,
      finishReason: finish_reason === "length" ? "length" : message.refusal || finish_reason === "content_filter" ? "blocked"
        : calls.length ? "tool_calls" : finish_reason === "stop" ? "stop" : "blocked",
      usage: { promptTokens: providerTokens(usage?.prompt_tokens), completionTokens: providerTokens(usage?.completion_tokens),
        totalTokens: providerTokens(usage?.total_tokens),
        ...(usage?.prompt_tokens_details?.cached_tokens !== undefined && { cachedPromptTokens: providerTokens(usage.prompt_tokens_details.cached_tokens) }) },
    };
  }

  async streamText(input: AiGenerateInput, onDelta: TextDelta): Promise<AiGenerateResult> {
    const response = await this.fetcher("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model, stream: true, stream_options: { include_usage: true },
        reasoning_effort: this.requestReasoningEffort, max_completion_tokens: input.maxOutputTokens ?? 640,
        messages: [{ role: "system", content: input.system }, { role: "user", content: input.prompt }],
      }),
      signal: input.signal,
    });
    return readTextStream(response, this.name, this.model, data => {
      const frame = data as {
        choices?: Array<{ delta?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      return {
        delta: frame.choices?.[0]?.delta?.content ?? "",
        ...(frame.usage && { usage: { promptTokens: frame.usage.prompt_tokens ?? 0, completionTokens: frame.usage.completion_tokens ?? 0, totalTokens: frame.usage.total_tokens ?? 0 } }),
      };
    }, onDelta);
  }

  async generate(input: AiGenerateInput): Promise<AiGenerateResult> {
    const request: RequestInit = {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: "system", content: input.system }, { role: "user", content: input.image ? [
          { type: "text", text: input.prompt },
          { type: "image_url", image_url: { url: `data:${input.image.mimeType};base64,${input.image.data}` } },
        ] : input.prompt }],
        response_format: { type: "json_object" },
        reasoning_effort: this.requestReasoningEffort,
        max_completion_tokens: input.maxOutputTokens ?? 1800,
      }),
      signal: input.signal,
    };

    let response: Response | undefined; let httpAttempts = 0;
    const maxAttempts = Math.min(input.maxHttpAttempts ?? MAX_ATTEMPTS, MAX_ATTEMPTS);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      httpAttempts = attempt + 1;
      response = await this.fetcher("https://api.openai.com/v1/chat/completions", request);
      if (response.ok) break;

      const providerError = await readProviderError(response);
      const classified = classifyProviderError(response.status, providerError);
      const finalAttempt = attempt === maxAttempts - 1;
      if (!classified.retryable || !RETRYABLE_STATUSES.has(response.status) || finalAttempt) throw classified;

      const retryAfter = retryAfterMilliseconds(response.headers.get("retry-after"));
      const delay = retryAfter ?? (400 * 2 ** attempt + Math.floor(Math.random() * 100));
      if (delay > MAX_INTERACTIVE_RETRY_DELAY_MS) {
        throw classified;
      }
      await this.sleeper(delay + Math.floor(Math.random() * 100), input.signal);
    }
    if (!response?.ok) throw new OpenAiProviderError("openai_request_failed", "OpenAI could not complete the request.", false);

    const body = await response.json() as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const length = body.choices?.[0]?.finish_reason === "length";
    const text = body.choices?.[0]?.message?.content ?? "";
    if (!text && !length) throw new Error("openai_empty_response");
    return {
      text,
      ...(length && { finishReason: "length" as const }),
      provider: this.name,
      model: this.model,
      usage: {
        promptTokens: body.usage?.prompt_tokens ?? 0,
        completionTokens: body.usage?.completion_tokens ?? 0,
        totalTokens: body.usage?.total_tokens ?? 0,
      },
      httpAttempts,
    };
  }
}

async function readProviderError(response: Response): Promise<OpenAiErrorBody> {
  try {
    return await response.json() as OpenAiErrorBody;
  } catch {
    return {};
  }
}

function classifyProviderError(status: number, body: OpenAiErrorBody): OpenAiProviderError {
  const code = body.error?.code?.toLowerCase() ?? "";
  const type = body.error?.type?.toLowerCase() ?? "";
  const exactMessage = body.error?.message?.trim();
  const message = (fallback: string): string => exactMessage || fallback;
  if (code === "credit_balance_exhausted") {
    return new OpenAiProviderError(code, message("OpenAI API credits are exhausted. Add credits, then retry."), false);
  }
  if (["organization_spend_limit_exceeded", "project_spend_limit_exceeded", "billing_hard_limit_reached"].includes(code)) {
    return new OpenAiProviderError(code, message("The OpenAI project or organization spend limit has been reached. Increase the limit, then retry."), false);
  }
  if (["organization_usage_limit_exceeded", "project_usage_limit_exceeded"].includes(code)) {
    return new OpenAiProviderError(code, message("The OpenAI project or organization usage limit has been reached. Increase the limit, then retry."), false);
  }
  if (code === "insufficient_quota" || type === "insufficient_quota") {
    return new OpenAiProviderError("insufficient_quota", message("The OpenAI API quota is exhausted. Check billing and usage limits, then retry."), false);
  }
  if (status === 429) {
    return new OpenAiProviderError(code || "openai_rate_limited", message("OpenAI is temporarily rate-limited. Wait briefly and retry."), true);
  }
  if (status === 503) {
    return new OpenAiProviderError(code || "openai_overloaded", message("OpenAI is temporarily overloaded. Wait briefly and retry."), true);
  }
  return new OpenAiProviderError(code || `openai_http_${status}`, message(`OpenAI request failed (HTTP ${status}).`), RETRYABLE_STATUSES.has(status));
}

function retryAfterMilliseconds(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return undefined;
  return Math.max(0, date - Date.now());
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
