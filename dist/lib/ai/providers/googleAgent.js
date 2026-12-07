import { randomUUID } from "node:crypto";
import { z } from "zod";
import { agentHttp, providerTokens, uniqueCalls } from "./agentHttp.js";
import { AiAgentProviderError } from "./types.js";
const part = z.looseObject({
    text: z.string().optional(),
    thought: z.boolean().optional(),
    functionCall: z.object({ id: z.string().min(1).optional(), name: z.string().min(1), args: z.unknown().optional() }).optional(),
});
const reply = z.object({
    candidates: z.array(z.object({ content: z.object({ parts: z.array(part).optional() }).optional(), finishReason: z.string().optional() })).optional(),
    promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
    usageMetadata: z.object({ promptTokenCount: z.unknown(), candidatesTokenCount: z.unknown(), thoughtsTokenCount: z.unknown(), totalTokenCount: z.unknown() }).optional(),
});
export async function googleAgentTurn(provider, model, fetcher, endpoint, headers, input) {
    const contents = input.messages.map(message => {
        if (message.role === "user")
            return { role: "user", parts: [{ text: message.text }] };
        // Replay the exact provider parts, including opaque thought signatures. They stay in request memory.
        if (message.role === "assistant")
            return { role: "model", parts: message.native ?? [{ text: message.text }] };
        return { role: "user", parts: message.results.map(({ call, result }) => ({
                functionResponse: { ...(call.nativeId && { id: call.nativeId }), name: call.name, response: result },
            })) };
    });
    const parsed = reply.safeParse(await agentHttp(fetcher, endpoint, headers, {
        systemInstruction: { parts: [{ text: input.system }] },
        contents,
        ...(input.tools.length && { tools: [{ functionDeclarations: input.tools.map(tool => ({
                        name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters,
                    })) }], toolConfig: { functionCallingConfig: { mode: input.finalOnly ? "NONE" : "AUTO" } } }),
        generationConfig: { maxOutputTokens: input.maxOutputTokens, ...(input.finalOnly && { responseMimeType: "application/json" }) },
    }, input));
    if (!parsed.success)
        throw new AiAgentProviderError("invalid_response");
    const { candidates, usageMetadata, promptFeedback } = parsed.data;
    const candidate = candidates?.[0];
    if (!candidate && !promptFeedback?.blockReason)
        throw new AiAgentProviderError("invalid_response");
    const parts = candidate?.content?.parts ?? [];
    const calls = parts.flatMap(({ functionCall }) => functionCall ? [{
            id: functionCall.id ?? randomUUID(), nativeId: functionCall.id, name: functionCall.name, arguments: functionCall.args ?? {},
        }] : []);
    uniqueCalls(calls.map(call => call.id));
    const text = parts.filter(item => !item.thought).map(item => item.text ?? "").join("");
    const finishReason = candidate?.finishReason;
    return {
        provider, model, text, calls, native: parts,
        finishReason: finishReason === "MAX_TOKENS" ? "length" : finishReason && finishReason !== "STOP" || !candidate ? "blocked"
            : calls.length ? "tool_calls" : "stop",
        usage: { promptTokens: providerTokens(usageMetadata?.promptTokenCount),
            completionTokens: providerTokens(usageMetadata?.candidatesTokenCount) + providerTokens(usageMetadata?.thoughtsTokenCount),
            totalTokens: providerTokens(usageMetadata?.totalTokenCount) },
    };
}
//# sourceMappingURL=googleAgent.js.map