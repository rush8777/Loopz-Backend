import { randomUUID } from "node:crypto";
import { env } from "../../config.js";
import { AiAgentProviderError, type AiAgentMessage, type AiToolResult } from "../ai/providers/types.js";
import { withinSignal } from "./adaptiveRetrieval.js";
import type { ActionDecision } from "./actionDecision.js";
import type { AgentOptions } from "./agent/context.js";
import { validateResponse } from "./agent/grounding.js";
import { systemPrompt } from "./agent/systemPrompt.js";
import { agentTools } from "./agent/tools.js";
import type { Citation } from "./evidence.js";
import type { GuidanceAction } from "./guidanceContract.js";
import type { HighlightAction } from "./highlight.js";
import type { TaskOffer } from "./task.js";
import type { SkillDiagnostics } from "../skills/contracts.js";

export type { Citation } from "./evidence.js";
export type GeoAgentAnswer = {
  schemaVersion: 1; conversationId: string; messageId: string; message: string; citations: Citation[];
  actions: (GuidanceAction | HighlightAction | TaskOffer)[];
};

const providerMessages: Record<AiAgentProviderError["code"], string> = {
  configuration: "Geo isn’t configured for chat on this site. Contact the site administrator for help.",
  unsupported_tools: "Geo’s configured model doesn’t support product guidance tools. Contact the site administrator for help.",
  credentials: "Geo couldn’t connect to its model. The site administrator can check the connection.",
  quota: "Geo has reached its model usage limit. Try again later.",
  rate_limit: "Geo is receiving too many requests. Try again shortly.",
  network: "Geo couldn’t reach its model. Try again shortly.",
  invalid_response: "Geo couldn’t verify the model’s response. Try asking about a specific feature.",
  unavailable: "Geo’s model is temporarily unavailable. Try again shortly.",
};

export async function answerFromKnowledge(options: AgentOptions) {
  const { config, provider, signal, onDelta, access, page } = options;
  const executionId = randomUUID();
  const started = performance.now();
  const deadline = AbortSignal.timeout(env.GEO_AGENT_REASONING_MS);
  const work = AbortSignal.any([signal, deadline]);
  const tools = agentTools(options, work);
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const flags = new Set<string>();
  let fallbackReason: string | undefined;
  let providerCalls = 0;
  let toolCalls = 0;
  let result: Awaited<ReturnType<typeof validateResponse>>;
  let proposal: ReturnType<typeof tools.proposals.get>;
  let fallback = config.fallback;
  let firstDeltaMs: number | null = null;
  const seenCallIds = new Set<string>();
  const initial = JSON.stringify({
    site: access.siteName?.slice(0, 100) ?? config.appearance.name,
    preferences: access.permitted ? config.instructions.slice(0, 1000) : "",
    currentPage: page && { name: page.name, route: page.route, revision: page.revision },
    screen: { available: options.screen?.available ?? false, consent: options.screen?.consent ?? false },
    guidance: options.productContext ? { active: true, step: options.productContext.step, total: options.productContext.total }
      : { active: !!access.hasActiveGuidance },
    history: options.history.slice(-4).map(({ question, message }) => ({ question: question.slice(0, 350), message: message.slice(0, 480) })),
    question: options.question,
  });
  const messages: AiAgentMessage[] = [{ role: "user", text: initial }];
  try {
    if (!provider) throw new AiAgentProviderError("configuration");
    if (!provider.agentTurn) throw new AiAgentProviderError("unsupported_tools");
    let contextBytes = Buffer.byteLength(initial);
    for (let round = 0; round < env.GEO_AGENT_MODEL_ROUNDS; round++) {
      work.throwIfAborted();
      const finalOnly = round === env.GEO_AGENT_MODEL_ROUNDS - 1 || toolCalls >= env.GEO_AGENT_TOOL_CALLS || contextBytes >= 16_000 || usage.totalTokens >= 15_000;
      const remaining = env.GEO_AGENT_REASONING_MS - (performance.now() - started);
      const turnSignal = AbortSignal.any([work, AbortSignal.timeout(Math.max(1, Math.ceil(finalOnly ? remaining : remaining * 0.85)))]);
      providerCalls++;
      const turn = await withinSignal(provider.agentTurn({
        system: systemPrompt, messages, tools: tools.definitions, finalOnly,
        maxOutputTokens: env.GEO_AGENT_OUTPUT_TOKENS, signal: turnSignal,
      }), turnSignal);
      usage.promptTokens += turn.usage.promptTokens;
      usage.completionTokens += turn.usage.completionTokens;
      usage.totalTokens += turn.usage.totalTokens || turn.usage.promptTokens + turn.usage.completionTokens;
      if (turn.finishReason === "length" || turn.finishReason === "blocked") {
        flags.add("invalid_provider_output");
        fallbackReason = turn.finishReason;
        break;
      }
      if (!turn.calls.length) {
        result = await withinSignal(validateResponse(turn.text, tools.evidence, work), work);
        if (!result) flags.add("invalid_provider_output");
        else if (result.rejectedLines) flags.add("unsupported_claim");
        break;
      }
      if (finalOnly) {
        flags.add("budget_exhausted");
        fallbackReason = "tool_or_model_budget";
        break;
      }
      if (turn.calls.length > 16 || turn.calls.some(call => seenCallIds.has(call.id))) throw new AiAgentProviderError("invalid_response");
      if (new Set(turn.calls.map(call => call.id)).size !== turn.calls.length) throw new AiAgentProviderError("invalid_response");
      turn.calls.forEach(call => seenCallIds.add(call.id));
      messages.push({ role: "assistant", text: turn.text, calls: turn.calls, native: turn.native });
      const remainingCalls = env.GEO_AGENT_TOOL_CALLS - toolCalls;
      const queue = turn.calls.slice(0, remainingCalls);
      toolCalls += queue.length;
      const execute = async (call: typeof queue[number]): Promise<AiToolResult> => ({ call, result: await tools.execute(call) });
      const reads = await withinSignal(Promise.all(queue.filter(call => tools.isRead(call.name)).map(execute)), work);
      const resolved = new Map(reads.map(item => [item.call.id, item]));
      for (const call of queue.filter(call => !tools.isRead(call.name))) resolved.set(call.id, await withinSignal(execute(call), work));
      const results = turn.calls.map(call => resolved.get(call.id) ?? { call, result: { error: "tool_budget_exhausted" } });
      if (turn.calls.length > queue.length) flags.add("budget_exhausted");
      contextBytes += Buffer.byteLength(JSON.stringify({ native: turn.native, calls: turn.calls, results }));
      messages.push({ role: "tools", results });
    }
    if (result?.proposal) {
      const selected = tools.proposals.get(result.proposal);
      if (selected && result.approved.has(selected.evidence) && await withinSignal(selected.validate(work), work)) proposal = selected;
      else flags.add("invalid_action_proposal");
    }
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted || error instanceof DOMException && error.name === "TimeoutError") {
      flags.add("reasoning_timeout");
      fallbackReason = "deadline";
      fallback = "Geo ran out of time checking your request. Try asking about one step or feature.";
    } else {
      const code = error instanceof AiAgentProviderError ? error.code : "unavailable";
      flags.add("provider_failure");
      fallbackReason = code;
      fallback = providerMessages[code];
    }
  } finally {
    tools.embeds.finish();
  }
  signal.throwIfAborted();
  const message = result?.message || fallback;
  firstDeltaMs = Math.round(performance.now() - started);
  onDelta(message);
  if (tools.embeds.usage.failed) flags.add("embedding_failure");
  const metrics = tools.skills;
  const recommendation: SkillDiagnostics["recommendation"] = proposal?.type === "start_guide"
    ? { schemaVersion: 1, decision: "recommend_skill", skillId: proposal.skill.id, skillVersionId: proposal.skill.versionId,
      reason: "Selected by Geo from the eligible published walkthroughs." }
    : { schemaVersion: 1, decision: "answer_only" };
  const actionDecision: ActionDecision = {
    intent: proposal?.type === "highlight_element" ? "locate_element" : proposal ? "guide_workflow" : "explain",
    resolution: "model", candidateCount: proposal ? 1 : 0, capability: proposal?.type,
    candidate: proposal?.name, evidenceRef: proposal?.evidence,
    ...(flags.has("invalid_action_proposal") && { reason: "answer_action_mismatch" }),
  };
  const retrievalMs = tools.trace.reduce((sum, tool) => sum + (tool.cached ? 0 : tool.durationMs), 0);
  const reasoning = { executionId, provider: provider?.name ?? null, model: provider?.model ?? null, flags: [...flags],
    providerCalls, toolCalls, tools: tools.trace, retrievalRounds: tools.trace.filter(tool => !tool.cached && /^(?:search_|list_)/.test(tool.name)).length,
    path: providerCalls > 1 ? "adaptive" : "standard", fallbackReason, embeddingCalls: tools.embeds.usage.calls,
    embeddingTokens: tools.embeds.usage.tokens, inputTokens: usage.promptTokens, outputTokens: usage.completionTokens,
    totalTokens: usage.totalTokens + tools.embeds.usage.tokens, firstDeltaMs, totalMs: Math.round(performance.now() - started) };
  const diagnostics: SkillDiagnostics = { recommendation, retrievalMs: metrics?.retrievalMs ?? 0,
    eligibleCount: metrics?.eligibleCount ?? 0, embeddingTokens: tools.embeds.usage.tokens,
    degraded: metrics?.degraded ?? tools.embeds.usage.failed, agent: reasoning };
  return {
    message, citations: result?.citations ?? [], tokens: usage.totalTokens + tools.embeds.usage.tokens,
    provider: provider?.name ?? null, model: provider?.model ?? null, reasoning, diagnostics, actionDecision,
    retrievedCount: tools.knowledge.size, retrievalMs, candidates: metrics?.candidates ?? [],
    documentation: access.preview ? [...tools.knowledge.values()].map(({ title, url, heading, score, content }) =>
      ({ title, url, heading, score, excerpt: content.slice(0, 400) })) : [],
    taskPlan: proposal?.type === "start_task" ? proposal.plan.task : undefined,
    taskInstruction: proposal?.type === "start_task" ? proposal.plan.instruction : undefined,
    navigation: proposal?.type === "start_task" && proposal.plan.navigation ? { kind: "planned" as const, plan: proposal.plan.navigation,
      message: proposal.plan.instruction } : undefined,
    highlight: proposal?.type === "highlight_element" ? proposal.target.element.id : undefined,
  };
}
