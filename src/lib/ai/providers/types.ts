export interface AiGenerateInput {
  system: string;
  prompt: string;
  image?: { mimeType: "image/png" | "image/jpeg" | "image/webp"; data: string };
  maxOutputTokens?: number;
  maxHttpAttempts?: number;
  signal?: AbortSignal;
}

export interface AiGenerateResult {
  text: string;
  provider: "vertex" | "gemini" | "openai" | "mock";
  model: string;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number; cachedPromptTokens?: number };
  /** Provider HTTP attempts for this logical output call, when observable. */
  httpAttempts?: number;
  finishReason?: "length";
}

export interface AiProvider {
  readonly name: AiGenerateResult["provider"];
  readonly model: string;
  generate(input: AiGenerateInput): Promise<AiGenerateResult>;
  agentTurn?(input: AiAgentInput): Promise<AiAgentResult>;
  streamText?(input: AiGenerateInput, onDelta: (text: string) => void): Promise<AiGenerateResult>;
}

export type AiToolDefinition = { name: string; description: string; parameters: Record<string, unknown> };
export type AiToolCall = { id: string; name: string; arguments: unknown; nativeId?: string };
export type AiToolResult = { call: AiToolCall; result: Record<string, unknown> };
export type AiAgentMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; calls: AiToolCall[]; native?: unknown }
  | { role: "tools"; results: AiToolResult[] };

export interface AiAgentInput {
  system: string;
  messages: readonly AiAgentMessage[];
  tools: readonly AiToolDefinition[];
  finalOnly: boolean;
  maxOutputTokens: number;
  signal: AbortSignal;
}

export interface AiAgentResult extends Omit<AiGenerateResult, "finishReason"> {
  calls: AiToolCall[];
  native?: unknown;
  finishReason: "stop" | "tool_calls" | "length" | "blocked";
}

export class AiAgentProviderError extends Error {
  constructor(readonly code: "configuration" | "unsupported_tools" | "credentials" | "quota" | "rate_limit" | "network" | "invalid_response" | "unavailable") {
    super(code);
  }
}
