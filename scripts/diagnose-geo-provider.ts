// One synthetic model call using Geo's real provider adapter and tool schemas.
// Does not read conversations or mutate application data.
import { env } from "../src/config.js";
import { OpenAiProvider } from "../src/lib/ai/providers/openai.js";
import { agentTools } from "../src/lib/geoAgent/agent/tools.js";
import { systemPrompt } from "../src/lib/geoAgent/agent/systemPrompt.js";
import type { AgentOptions } from "../src/lib/geoAgent/agent/context.js";

if (!env.AI_ENABLED || env.AI_PROVIDER !== "openai" || !env.OPENAI_API_KEY) {
  throw new Error("This diagnostic requires AI_ENABLED=true and a configured OpenAI provider in the backend environment.");
}

const signal = AbortSignal.timeout(30_000);
const options = { access: { permitted: true, canStart: true }, config: { guidance: { enabled: true } },
  embedder: null } as unknown as AgentOptions;
const tools = agentTools(options, signal);
const inspectFetch: typeof fetch = async (url, init) => {
  const response = await fetch(url, init);
  console.log(`Provider HTTP status: ${response.status}`);
  if (!response.ok) {
    const body = await response.clone().json().catch(() => null) as { error?: { code?: unknown; type?: unknown; param?: unknown; message?: unknown } } | null;
    const error = body?.error;
    for (const field of ["type", "code", "param", "message"] as const) {
      const value = error?.[field];
      if (typeof value === "string") {
        // Never print the credential even if a provider reflects it in an error.
        console.log(`${field}: ${value.replaceAll(env.OPENAI_API_KEY!, "[redacted]").slice(0, 1200)}`);
      }
    }
  }
  return response;
};

console.log(`Provider: openai; model: ${env.OPENAI_MODEL}; synthetic tool definitions: ${tools.definitions.length}`);
const provider = new OpenAiProvider(env.OPENAI_MODEL, env.OPENAI_API_KEY, env.OPENAI_REASONING_EFFORT, inspectFetch);
try {
  const result = await provider.agentTurn({ system: systemPrompt, messages: [{ role: "user", text: "Hello" }],
    tools: tools.definitions, finalOnly: false, maxOutputTokens: env.GEO_AGENT_OUTPUT_TOKENS, signal });
  console.log(`Provider accepted request; finish reason: ${result.finishReason}; tokens: ${result.usage.totalTokens}`);
} catch (error) {
  console.error(`Diagnostic failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
} finally {
  tools.embeds.finish();
}
