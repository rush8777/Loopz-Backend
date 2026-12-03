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
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
  /** Provider HTTP attempts for this logical output call, when observable. */
  httpAttempts?: number;
  finishReason?: "length";
}

export interface AiProvider {
  readonly name: AiGenerateResult["provider"];
  readonly model: string;
  generate(input: AiGenerateInput): Promise<AiGenerateResult>;
  streamText?(input: AiGenerateInput, onDelta: (text: string) => void): Promise<AiGenerateResult>;
}
