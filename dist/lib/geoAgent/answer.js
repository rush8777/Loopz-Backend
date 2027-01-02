import { randomUUID } from "node:crypto";
import { env } from "../../config.js";
import { AiAgentProviderError } from "../ai/providers/types.js";
import { withinSignal } from "./adaptiveRetrieval.js";
import { validateResponse } from "./agent/grounding.js";
import { systemPrompt } from "./agent/systemPrompt.js";
import { agentTools } from "./agent/tools.js";
const providerMessages = {
    configuration: "Geo isn’t configured for chat on this site. Contact the site administrator for help.",
    unsupported_tools: "Geo’s configured model doesn’t support product guidance tools. Contact the site administrator for help.",
    credentials: "Geo couldn’t connect to its model. The site administrator can check the connection.",
    quota: "Geo has reached its model usage limit. Try again later.",
    rate_limit: "Geo is receiving too many requests. Try again shortly.",
    network: "Geo couldn’t reach its model. Try again shortly.",
    invalid_response: "Geo couldn’t verify the model’s response. Try asking about a specific feature.",
    unavailable: "Geo’s model is temporarily unavailable. Try again shortly.",
};
function matchesIntent(proposal, intent) {
    if (intent === "explain")
        return true;
    const location = proposal.type === "start_task" && proposal.plan.task.kind === "workflow" && !!proposal.plan.task.location;
    return (intent === "locate_element") === location;
}
async function validateDecision(result, tools, access, screenAvailable, signal) {
    const { decision, kinds, approved } = result;
    if (!result.message)
        return { error: "Use at least one grounded fact or a suitable neutral line." };
    if (decision.kind === "interactive") {
        const proposal = await tools.resolveAction(decision.action, signal, decision.intent);
        if (!proposal)
            return { error: "The action reference is unknown or ineligible. Use a verified action or explain why guidance is unavailable." };
        if (!matchesIntent(proposal, decision.intent)) {
            return { error: "Use locate_element for a highlight and guide_workflow for a route or walkthrough." };
        }
        const executing = proposal.type === "start_task" && proposal.plan.task.kind === "workflow" && !!proposal.plan.task.execution;
        if (decision.mode === "execute" && !executing)
            return { error: "Execute requires an eligible verified Execute plan. Offer Guide if execution is unavailable." };
        if (decision.mode === "guide" && executing)
            return { error: "Guide requires a visitor-controlled plan. Do not use an Execute plan." };
        if (kinds.has("clarification") || kinds.has("limitation") ||
            (approved.size > 0 ? !tools.supportsAction(proposal, approved) : !kinds.has("transition"))) {
            return { error: "The offer must match the selected action. Use its supporting evidence or a neutral offer." };
        }
        return { proposal };
    }
    if (decision.kind === "clarification") {
        return kinds.has("clarification") ? {} : { error: "Include a short clarification question." };
    }
    if (decision.kind === "continuation") {
        return access.hasActiveGuidance && tools.isProgressEvidence(approved) && !kinds.has("clarification") ? {}
            : { error: "Continuation requires evidence from the active guidance progress tool. Ask a question or explain the limitation if that evidence is unavailable." };
    }
    if (decision.kind === "text_only") {
        if (kinds.has("clarification") || decision.reason === "conversation" && (approved.size > 0 || !kinds.has("greeting") && !kinds.has("transition"))) {
            return { error: "Use the decision that matches the reply. Use clarification for a question, and guidance_unavailable for an actionable goal without a verified action." };
        }
        return {};
    }
    const { reason, target } = decision;
    const validReason = kinds.has("limitation") && !kinds.has("clarification") && (reason === "visitor_ineligible" ? !access.permitted :
        reason === "active_guidance" ? !!access.hasActiveGuidance :
            reason === "capability_unavailable" ? !!target || decision.intent === "locate_element" && !screenAvailable :
                !target);
    if (!validReason || target && (!tools.hasActionReference(target) || await tools.resolveAction(target, signal, decision.intent === "explain" ? undefined : decision.intent))) {
        return { error: "Give a supported action or an applicable reason with a brief limitation. Never cite an unknown reference as the reason." };
    }
    if (reason === "no_verified_match" && decision.intent !== "explain") {
        for (const action of tools.referencedActions(approved)) {
            const proposal = await tools.resolveAction(action, signal, decision.intent);
            if (proposal && matchesIntent(proposal, decision.intent)) {
                return { error: "The reply cites an eligible action. Offer it, or use text_only when the visitor requested text only." };
            }
        }
    }
    return {};
}
export async function answerFromKnowledge(options) {
    const { config, provider, signal, onDelta, access, localTrace } = options;
    const executionId = randomUUID();
    const started = performance.now();
    const deadline = AbortSignal.timeout(env.GEO_AGENT_REASONING_MS);
    const work = AbortSignal.any([signal, deadline]);
    const tools = agentTools(options, work);
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const flags = new Set();
    let fallbackReason;
    let providerCalls = 0;
    let cachedInputTokens;
    let toolCalls = 0;
    let result;
    let proposal;
    let correction;
    let correctionOutput;
    let firstActionMs = null;
    let initialContextMs = 0;
    let providerMs = 0;
    let fallback = config.fallback;
    let groundedFallback;
    let fallbackCitations = [];
    const seenCallIds = new Set();
    try {
        if (!provider)
            throw new AiAgentProviderError("configuration");
        if (!provider.agentTurn)
            throw new AiAgentProviderError("unsupported_tools");
        const contextStarted = performance.now();
        const pageContext = await tools.initialContext();
        const initialContext = {
            site: access.siteName?.slice(0, 100) ?? config.appearance.name,
            preferences: access.permitted ? config.instructions.slice(0, 1000) : "",
            ...pageContext,
            capabilities: { offerHighlight: access.permitted && access.canStart && !!options.screen?.available,
                verifiedNavigation: access.permitted && access.canStart && !!options.navigation,
                publishedGuides: access.permitted && access.canStart && !!config.guidance?.enabled && !!config.skillIds?.length },
            screen: { available: options.screen?.available ?? false, consent: options.screen?.consent ?? false },
            guidance: options.productContext ? { active: true, step: options.productContext.step, total: options.productContext.total }
                : { active: !!access.hasActiveGuidance },
            history: (options.continuation ? [] : options.history.slice(-2)).map(({ question, message, clarification }) => ({ question: question.slice(0, 350), message: message.slice(0, 320), ...(clarification && { clarification }) })),
            pendingClarification: options.history.at(-1)?.clarification || undefined,
            question: options.question,
            continuation: options.continuation,
        };
        const initial = JSON.stringify(initialContext);
        initialContextMs = Math.round(performance.now() - contextStarted);
        localTrace?.record("initial_context", { historyLength: initialContext.history.length,
            question: localTrace.fingerprint(options.question), fingerprint: localTrace.fingerprint(initial),
            screenAvailable: options.screen?.available, consent: options.screen?.consent,
            candidates: pageContext.currentPage?.controls.map(control => control.ref),
            systemBytes: Buffer.byteLength(systemPrompt), toolDefinitionBytes: Buffer.byteLength(JSON.stringify(tools.definitions)),
            historyBytes: Buffer.byteLength(JSON.stringify(initialContext.history)),
            interfaceBytes: Buffer.byteLength(JSON.stringify(pageContext.currentPage ?? null)),
            knowledgeBytes: Buffer.byteLength(JSON.stringify(pageContext.relevantKnowledge ?? [])),
            skillBytes: Buffer.byteLength(JSON.stringify(pageContext.relevantSkills ?? [])),
        });
        const messages = [{ role: "user", text: initial }];
        const retrievedResults = [];
        let contextBytes = Buffer.byteLength(initial);
        for (let round = 0; round < env.GEO_AGENT_MODEL_ROUNDS || !!correction; round++) {
            work.throwIfAborted();
            const finalOnly = !!correction || round === env.GEO_AGENT_MODEL_ROUNDS - 1 || toolCalls >= env.GEO_AGENT_TOOL_CALLS || contextBytes >= 16_000 || usage.totalTokens >= 15_000;
            const remaining = env.GEO_AGENT_REASONING_MS - (performance.now() - started);
            const turnSignal = AbortSignal.any([work, AbortSignal.timeout(Math.max(1, Math.ceil(finalOnly ? remaining : remaining * 0.85)))]);
            providerCalls++;
            const modelStarted = performance.now();
            // Repair only the decision using already retrieved references. Omit tool
            // schemas/native transcript on recovery; never repeat retrieval.
            const recovery = correction || finalOnly && contextBytes >= 16_000
                ? { ...initialContext, retrieved: [], previousOutput: correctionOutput } : undefined;
            if (recovery) {
                for (const item of [...retrievedResults].reverse()) {
                    const entry = { name: item.call.name, result: item.result };
                    if (Buffer.byteLength(JSON.stringify(recovery)) + Buffer.byteLength(JSON.stringify(entry)) <= 14_000)
                        recovery.retrieved.unshift(entry);
                }
            }
            const turn = await withinSignal(provider.agentTurn({
                system: correction ? systemPrompt + "\n\nThe previous final decision failed validation. " + correction +
                    " Return a corrected final JSON object using only the references already provided." : systemPrompt,
                messages: recovery ? [{ role: "user", text: JSON.stringify(recovery) }] : messages,
                tools: recovery || finalOnly ? [] : round === 0 ? tools.definitions.filter(tool => ["plan_live_task", "search_knowledge", "search_skills", "search_interface", "plan_navigation", "create_guidance_plan", "get_page_content", "get_task_progress", "get_guide_details"].includes(tool.name)) : tools.definitions, finalOnly,
                maxOutputTokens: env.GEO_AGENT_OUTPUT_TOKENS, signal: turnSignal,
            }), turnSignal);
            providerMs += performance.now() - modelStarted;
            localTrace?.record("model_turn", { round, finalOnly, contextBytes, corrected: !!correction,
                durationMs: Math.round(performance.now() - modelStarted), finish: turn.finishReason,
                inputTokens: turn.usage.promptTokens, outputTokens: turn.usage.completionTokens,
                cachedInputTokens: turn.usage.cachedPromptTokens,
                tools: turn.calls.map(call => call.name) });
            usage.promptTokens += turn.usage.promptTokens;
            if (turn.usage.cachedPromptTokens !== undefined)
                cachedInputTokens = (cachedInputTokens ?? 0) + turn.usage.cachedPromptTokens;
            usage.completionTokens += turn.usage.completionTokens;
            usage.totalTokens += turn.usage.totalTokens || turn.usage.promptTokens + turn.usage.completionTokens;
            if (turn.finishReason === "length" || turn.finishReason === "blocked") {
                flags.add("invalid_provider_output");
                fallbackReason = turn.finishReason;
                break;
            }
            if (!turn.calls.length) {
                let parseError;
                let finalText = turn.text;
                // The model can propose a workflow directly in its final decision. The
                // existing planner still validates every reference, transition and permission.
                // Only the verified plan ref reaches the regular response validator.
                let inline;
                try {
                    inline = JSON.parse(turn.text.replace(/^\s*```(?:json)?\s*\n|\n\s*```\s*$/g, ""));
                }
                catch { /* Normal validation reports malformed JSON. */ }
                if (inline?.kind === "execute" && inline.action?.type === "start_task" && inline.action.adaptive === true) {
                    if (Object.keys(inline.action).some(key => key !== "type" && key !== "adaptive") || !access.adaptiveExecution || toolCalls >= env.GEO_AGENT_TOOL_CALLS) {
                        parseError = "Invalid inline live execution proposal.";
                    }
                    else {
                        toolCalls++;
                        const call = { id: "inline-live-" + round, name: "plan_live_task", arguments: {} };
                        const planned = await withinSignal(tools.execute(call), work);
                        retrievedResults.push({ call, result: planned });
                        if ("verifiedPlan" in planned && typeof planned.verifiedPlan === "string") {
                            inline.action = { type: "start_task", target: planned.verifiedPlan };
                            finalText = JSON.stringify(inline);
                        }
                        else
                            parseError = "Live execution proposal rejected.";
                    }
                }
                else if (inline && (inline.kind === "guide" || inline.kind === "execute") && inline.action?.type === "start_task" && inline.action.workflow !== undefined) {
                    const action = inline.action;
                    if (action.target !== undefined || Object.keys(action).some(key => key !== "type" && key !== "workflow") || toolCalls >= env.GEO_AGENT_TOOL_CALLS) {
                        parseError = "Invalid inline workflow proposal.";
                    }
                    else {
                        toolCalls++;
                        const call = { id: "inline-workflow-" + round, name: "plan_workflow", arguments: action.workflow };
                        const planned = await withinSignal(tools.execute(call), work);
                        retrievedResults.push({ call, result: planned });
                        if ("verifiedPlan" in planned && typeof planned.verifiedPlan === "string") {
                            inline.action = { type: "start_task", target: planned.verifiedPlan };
                            finalText = JSON.stringify(inline);
                        }
                        else
                            parseError = `Workflow proposal rejected: ${typeof planned.error === "string" ? planned.error : "invalid_plan"}.`;
                    }
                }
                const checked = parseError ? undefined : await withinSignal(validateResponse(finalText, tools.evidence, work, error => { parseError = error; }), work);
                const validation = checked && await withinSignal(validateDecision(checked, tools, access, !!options.screen?.available, work), work);
                localTrace?.record("decision_validation", { decision: checked?.decision.kind,
                    approvedEvidence: checked ? [...checked.approved] : [], rejectedLines: checked?.rejectedLines,
                    error: validation?.error ?? parseError, plan: validation?.proposal?.type,
                    execution: validation?.proposal?.type === "start_task" && validation.proposal.plan.task.kind === "workflow" && !!validation.proposal.plan.task.execution });
                if (checked?.rejectedLines)
                    flags.add("unsupported_claim");
                if (checked?.message && checked.kinds.size === 1 && checked.kinds.has("fact") && checked.citations.length)
                    groundedFallback = turn.text;
                if (checked && validation && !validation.error) {
                    result = checked;
                    proposal = validation.proposal;
                    if (proposal)
                        firstActionMs = Math.round(performance.now() - started);
                    break;
                }
                flags.add(checked ? "guidance_decision_mismatch" : "invalid_provider_output");
                if (checked?.decision.kind === "interactive")
                    flags.add("invalid_action_proposal");
                if (correction || usage.totalTokens >= 19_000 || env.GEO_AGENT_REASONING_MS - (performance.now() - started) < 1_500) {
                    fallbackReason = "invalid_guidance_decision";
                    break;
                }
                correction = (validation?.error ?? parseError ?? "Use the specified decision contract.") +
                    (checked?.decision.kind === "text_only" && checked.rejectedLines
                        ? ' Use one factual line per independent fact. For each line cite the single supporting document evidence reference (the evidence field, never ref) and set sourceParagraph to the 1-based paragraph number in its excerpt, counting blank-line-separated paragraphs. Geo may display that paragraph verbatim. Choose only complete paragraphs that answer the question and retain applicable qualifications.'
                        : "");
                flags.add("corrected_decision");
                correctionOutput = turn.text.slice(0, 1800);
                continue;
            }
            if (finalOnly) {
                flags.add("budget_exhausted");
                fallbackReason = "tool_or_model_budget";
                break;
            }
            if (turn.calls.length > 16 || turn.calls.some(call => seenCallIds.has(call.id)))
                throw new AiAgentProviderError("invalid_response");
            if (new Set(turn.calls.map(call => call.id)).size !== turn.calls.length)
                throw new AiAgentProviderError("invalid_response");
            turn.calls.forEach(call => seenCallIds.add(call.id));
            messages.push({ role: "assistant", text: turn.text, calls: turn.calls, native: turn.native });
            const remainingCalls = env.GEO_AGENT_TOOL_CALLS - toolCalls;
            const queue = turn.calls.slice(0, remainingCalls);
            toolCalls += queue.length;
            const execute = async (call) => ({ call, result: await tools.execute(call) });
            const reads = await withinSignal(Promise.all(queue.filter(call => tools.isRead(call.name)).map(execute)), work);
            const resolved = new Map(reads.map(item => [item.call.id, item]));
            for (const call of queue.filter(call => !tools.isRead(call.name)))
                resolved.set(call.id, await withinSignal(execute(call), work));
            const results = turn.calls.map(call => resolved.get(call.id) ?? { call, result: { error: "tool_budget_exhausted" } });
            retrievedResults.push(...results);
            if (turn.calls.length > queue.length)
                flags.add("budget_exhausted");
            contextBytes += Buffer.byteLength(JSON.stringify({ native: turn.native, calls: turn.calls, results }));
            messages.push({ role: "tools", results });
        }
    }
    catch (error) {
        signal.throwIfAborted();
        if (deadline.aborted || error instanceof DOMException && error.name === "TimeoutError") {
            flags.add("reasoning_timeout");
            fallbackReason = "deadline";
            fallback = "Geo ran out of time checking your request. Try asking about one step or feature.";
        }
        else {
            const code = error instanceof AiAgentProviderError ? error.code : "unavailable";
            flags.add("provider_failure");
            fallbackReason = code;
            fallback = providerMessages[code];
        }
    }
    finally {
        tools.embeds.finish();
    }
    signal.throwIfAborted();
    if (!result && (fallbackReason === "invalid_guidance_decision" || fallbackReason === "tool_or_model_budget" || fallbackReason === "length" || fallbackReason === "blocked")) {
        fallback = tools.knowledge.size ? "I found related help content, but couldn’t verify a reliable response. Which part of your request would you like help with?"
            : "I couldn’t verify a reliable response to your request. Could you clarify what you’d like help with?";
        if (groundedFallback && !work.aborted) {
            const checked = await withinSignal(validateResponse(groundedFallback, tools.evidence, work), work).catch(() => undefined);
            if (checked?.message && checked.kinds.size === 1 && checked.kinds.has("fact") && checked.citations.length) {
                fallback = `${checked.message}\nI couldn’t verify the next action. Could you clarify what you want to do?`;
                fallbackCitations = checked.citations;
            }
        }
    }
    const message = result?.decision.kind === "interactive" && result.decision.executionUnavailable && result.decision.mode === "guide"
        ? `${result.message} Automatic execution is unavailable for the requested steps; you can follow the guidance yourself.` : result?.message || fallback;
    const firstDeltaMs = Math.round(performance.now() - started);
    onDelta(message);
    if (tools.embeds.usage.failed)
        flags.add("embedding_failure");
    const metrics = tools.skills;
    const recommendation = proposal?.type === "start_guide"
        ? { schemaVersion: 1, decision: "recommend_skill", skillId: proposal.skill.id, skillVersionId: proposal.skill.versionId,
            reason: "Selected by Geo from the eligible published walkthroughs." }
        : { schemaVersion: 1, decision: "answer_only" };
    const decision = result?.decision;
    const actionDecision = {
        intent: decision && "intent" in decision ? decision.intent : decision?.kind === "continuation" ? "guide_workflow" : "explain",
        outcome: decision?.kind ?? "fallback",
        resolution: "model", candidateCount: proposal ? 1 : 0, capability: proposal?.type,
        candidate: proposal?.name, evidenceRef: proposal?.evidence,
        reason: decision?.kind === "guidance_unavailable" ? decision.reason
            : !decision && flags.has("guidance_decision_mismatch") ? "answer_action_mismatch" : undefined,
    };
    const retrievalMs = tools.trace.reduce((sum, tool) => sum + (tool.cached ? 0 : tool.durationMs), 0);
    const reasoning = { executionId, provider: provider?.name ?? null, model: provider?.model ?? null, flags: [...flags],
        providerCalls, toolCalls, tools: tools.trace, retrievalRounds: tools.trace.filter(tool => !tool.cached && /^(?:search_|list_)/.test(tool.name)).length,
        path: providerCalls > 1 ? "adaptive" : proposal?.type === "start_task" && proposal.target ? "fast" : "standard", fallbackReason, embeddingCalls: tools.embeds.usage.calls,
        initialContextMs, providerMs: Math.round(providerMs), knowledgeMs: tools.knowledgeMs, localTrace: localTrace?.events, embeddingTokens: tools.embeds.usage.tokens, inputTokens: usage.promptTokens, cachedInputTokens, outputTokens: usage.completionTokens,
        totalTokens: usage.totalTokens + tools.embeds.usage.tokens, firstDeltaMs, firstActionMs, totalMs: Math.round(performance.now() - started) };
    const diagnostics = { recommendation, retrievalMs: metrics?.retrievalMs ?? 0,
        eligibleCount: metrics?.eligibleCount ?? 0, embeddingTokens: tools.embeds.usage.tokens,
        degraded: metrics?.degraded ?? tools.embeds.usage.failed, agent: reasoning };
    return {
        message, citations: result?.citations ?? fallbackCitations, tokens: usage.totalTokens + tools.embeds.usage.tokens,
        provider: provider?.name ?? null, model: provider?.model ?? null, reasoning, diagnostics, actionDecision,
        retrievedCount: tools.knowledge.size, retrievalMs, candidates: metrics?.candidates ?? [],
        documentation: access.preview ? [...tools.knowledge.values()].map(({ title, url, heading, score, content }) => ({ title, url, heading, score, excerpt: content.slice(0, 400) })) : [],
        objective: decision?.kind === "interactive" && decision.intent === "guide_workflow" ? decision.objective : undefined,
        taskPlan: proposal?.type === "start_task" ? proposal.plan.task : undefined,
        taskInstruction: proposal?.type === "start_task" ? proposal.plan.instruction : undefined,
        navigation: proposal?.type === "start_task" && proposal.plan.navigation ? { kind: "planned", plan: proposal.plan.navigation,
            message: proposal.plan.instruction } : undefined,
        highlight: proposal?.type === "start_task" && proposal.plan.task.kind === "workflow" && proposal.plan.task.location ? proposal.target?.element.id : undefined,
    };
}
//# sourceMappingURL=answer.js.map