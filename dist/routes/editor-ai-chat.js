import { inspectDesignCandidate } from "../lib/ai/designInspection.js";
import { PassThrough } from "node:stream";
import { and, desc, eq, gte } from "drizzle-orm";
import { aiConversations, aiMessages, aiProviderUsage, aiToolExecutions, experiences, experienceVersions, guideCaptureCheckpoints, segments } from "../db/schema.js";
import { env } from "../config.js";
import { EditorAiTurnError, EditorProposalValidationError, editorAiRequestSchema, runEditorAiTurn, validateEditorContextAgainstDraft, validateEditorProposalAgainstDraft } from "../lib/ai/editor.js";
import { flowAiRequestSchema, getFlowAiScope } from "../lib/ai/flowEditor.js";
import { EDITOR_AI_STREAM_MEDIA_TYPE, editorAiStreamFrame } from "../lib/ai/editorProgress.js";
export async function handleEditorAiChat(request, reply, db, aiProvider, site, experience, userId, surface) {
    if (experience.kind === "guide") {
        const [recording] = await db.select({ purpose: guideCaptureCheckpoints.recordingPurpose }).from(guideCaptureCheckpoints)
            .where(eq(guideCaptureCheckpoints.experienceId, experience.id)).limit(1);
        if (recording?.purpose === "skill_demonstration")
            return reply.code(409).send({ error: "recording_purpose_mismatch" });
    }
    if (!aiProvider)
        return reply.code(503).send({ error: "ai_disabled", message: "Geo is not configured on the backend." });
    const flowRequest = surface === "flow" ? flowAiRequestSchema.safeParse(request.body) : undefined;
    const parsed = flowRequest ?? editorAiRequestSchema.safeParse(request.body);
    if (!parsed.success)
        return reply.code(400).send({ error: "invalid_body", details: parsed.error.flatten() });
    if (experience.builderMode !== "onsite" || !["widget", "guide", "checklist"].includes(experience.kind))
        return reply.code(409).send({ error: "ai_editor_unsupported" });
    const experienceId = experience.id;
    const guideContext = "guide" in parsed.data.context;
    const surveyContext = "steps" in parsed.data.context;
    const checklistContext = "checklist" in parsed.data.context;
    if (parsed.data.context.experience.id !== experience.id || parsed.data.context.experience.widgetType !== experience.widgetType || guideContext !== (experience.kind === "guide") || surveyContext !== (experience.widgetType === "survey") || checklistContext !== (experience.kind === "checklist"))
        return reply.code(409).send({ error: "stale_editor_context" });
    const versions = await db.select().from(experienceVersions).where(eq(experienceVersions.experienceId, experience.id));
    const draft = versions.find(item => item.state === "draft");
    if (!draft || draft.revision !== parsed.data.revision)
        return reply.code(409).send({ error: "draft_conflict", currentRevision: draft?.revision });
    const definition = draft.definition;
    const flow = flowRequest?.success
        ? getFlowAiScope(definition, flowRequest.data)
        : undefined;
    if (surface === "flow" && !flow)
        return reply.code(409).send({ error: "ai_editor_unsupported", message: "Choose an editable cell composition in the canvas." });
    const serverResources = checklistContext ? {
        guides: await db.select({ id: experiences.id, name: experiences.name, status: experiences.status }).from(experiences).where(and(eq(experiences.siteId, site.id), eq(experiences.kind, "guide"))).limit(200),
        segments: await db.select({ id: segments.id, name: segments.name }).from(segments).where(eq(segments.siteId, site.id)).limit(200),
    } : undefined;
    const input = flow?.validationInput ?? parsed.data;
    if (flow && serverResources && "checklist" in input.context) {
        input.context.resources = serverResources;
        Object.assign(flow.modelContext, { resources: serverResources });
    }
    try {
        validateEditorContextAgainstDraft(definition, input, serverResources);
    }
    catch (error) {
        request.log.warn({ err: error, experienceId }, "Editor AI context is stale");
        return reply.code(409).send({ error: "stale_editor_context", message: error instanceof Error ? error.message : "Editor context no longer matches the draft." });
    }
    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const usage = await db.select({ totalTokens: aiProviderUsage.totalTokens }).from(aiProviderUsage).where(and(eq(aiProviderUsage.orgId, site.orgId), gte(aiProviderUsage.createdAt, dayStart)));
    if (usage.reduce((total, row) => total + row.totalTokens, 0) >= env.AI_DAILY_TOKEN_LIMIT)
        return reply.code(429).send({ error: "ai_daily_limit", message: "This workspace reached its daily AI usage limit." });
    let conversation = parsed.data.conversationId ? (await db.select().from(aiConversations).where(and(eq(aiConversations.id, parsed.data.conversationId), eq(aiConversations.siteId, site.id), eq(aiConversations.userId, userId))).limit(1))[0] : undefined;
    if (parsed.data.conversationId && !conversation)
        return reply.code(404).send({ error: "conversation_not_found" });
    if (!conversation)
        [conversation] = await db.insert(aiConversations).values({ orgId: site.orgId, siteId: site.id, userId, title: `Builder: ${experience.name}`.slice(0, 120) }).returning();
    const now = new Date();
    const [userMessage] = await db.insert(aiMessages).values({ conversationId: conversation.id, role: "user", content: parsed.data.prompt, createdAt: now }).returning();
    const [execution] = await db.insert(aiToolExecutions).values({
        conversationId: conversation.id,
        messageId: userMessage.id,
        toolName: surface === "flow" ? "flow_editor_generation" : "live_editor_generation",
        status: "running",
        inputSummary: { promptLength: parsed.data.prompt.length, revision: parsed.data.revision, selectionKind: parsed.data.context.selection.kind },
        startedAt: now,
    }).returning();
    const history = await db.select({ role: aiMessages.role, content: aiMessages.content }).from(aiMessages).where(eq(aiMessages.conversationId, conversation.id)).orderBy(desc(aiMessages.createdAt)).limit(10);
    const wantsStream = String(request.headers.accept ?? "").toLowerCase().includes(EDITOR_AI_STREAM_MEDIA_TYPE);
    const startedAt = Date.now();
    const abort = new AbortController();
    let stream = null;
    let sequence = 0;
    let terminal = false;
    let heartbeat;
    const elapsedMs = () => Math.max(0, Date.now() - startedAt);
    const writeEvent = (event) => {
        if (!stream || terminal)
            return;
        const terminalEvent = event.type === "result" || event.type === "error";
        stream.write(editorAiStreamFrame({ ...event, requestId: execution.id, sequence: ++sequence, elapsedMs: elapsedMs() }));
        if (terminalEvent) {
            terminal = true;
            stream.end();
        }
    };
    const onIncomingAborted = () => abort.abort(new DOMException("The client disconnected.", "AbortError"));
    const onOutgoingClose = () => { if (!reply.raw.writableEnded)
        abort.abort(new DOMException("The client disconnected.", "AbortError")); };
    request.raw.once("aborted", onIncomingAborted);
    reply.raw.once("close", onOutgoingClose);
    if (wantsStream) {
        stream = new PassThrough();
        reply.header("cache-control", "no-cache, no-transform").header("x-accel-buffering", "no").type(EDITOR_AI_STREAM_MEDIA_TYPE).send(stream);
        heartbeat = setInterval(() => writeEvent({ type: "heartbeat" }), 10_000);
    }
    try {
        const result = await runEditorAiTurn(aiProvider, input, history.reverse(), abort.signal, proposal => {
            validateEditorProposalAgainstDraft(definition, input, proposal, serverResources);
            flow?.validate(proposal);
        }, {
            flow,
            image: flowRequest?.data?.image,
            deadlineMs: env.EDITOR_AI_DEADLINE_MS,
            theme: "visualTheme" in definition && definition.visualTheme ? definition.design?.theme : undefined,
            onProgress: progress => writeEvent({ type: "progress", ...progress }),
            inspect: flow && wantsStream ? async (proposal, signal) => {
                const affected = new Set([
                    ...proposal.operations.map(operation => "stepId" in operation ? operation.stepId : undefined),
                    ...(proposal.presentations ?? []).map(presentation => presentation.stepId),
                ]);
                const targets = flow.targetIds.flatMap((stepId, index) => affected.has(stepId) ? [{ key: `target-${index}`, stepId }] : []);
                const report = await inspectDesignCandidate(`${site.orgId}:${site.id}:${userId}`, draft.revision, targets.map(target => target.key), signal, id => writeEvent({ type: "candidate", id, revision: draft.revision, proposal, targets }));
                if (report.state === "failed") {
                    throw new EditorProposalValidationError("sdk_preview", report.issues.map(issue => {
                        const target = targets.find(target => target.key === issue.widget);
                        return `${target?.stepId ?? "Widget"} · ${issue.code} · ${issue.message}`;
                    }));
                }
                return report.state;
            } : undefined,
        });
        const finalResult = { conversationId: conversation.id, revision: draft.revision, markdown: result.markdown, proposal: result.proposal, ...(flow && result.proposal ? { verification: result.verification } : {}) };
        const completedAt = new Date();
        await Promise.all([
            db.insert(aiMessages).values({ conversationId: conversation.id, role: "assistant", content: result.markdown, proposal: result.proposal, createdAt: completedAt }),
            db.insert(aiProviderUsage).values({ orgId: site.orgId, siteId: site.id, userId, conversationId: conversation.id, provider: result.generation.provider, model: result.generation.model, promptTokens: result.generation.usage.promptTokens, completionTokens: result.generation.usage.completionTokens, totalTokens: result.generation.usage.totalTokens }),
            db.update(aiToolExecutions).set({ status: "completed", outputSummary: { proposalOperations: result.proposal?.operations.length ?? 0, logicalAttempts: result.generation.logicalAttempts, providerHttpAttempts: result.generation.httpAttempts ?? result.generation.logicalAttempts, phases: result.generation.phases, provider: result.generation.provider, model: result.generation.model, durationMs: elapsedMs(), outcome: result.proposal ? "proposal" : "explanation" }, completedAt }).where(eq(aiToolExecutions.id, execution.id)),
            db.update(aiConversations).set({ updatedAt: completedAt }).where(eq(aiConversations.id, conversation.id)),
        ]);
        if (flow) {
            const [current] = await db.select({ revision: experienceVersions.revision }).from(experienceVersions).where(and(eq(experienceVersions.id, draft.id), eq(experienceVersions.state, "draft"))).limit(1);
            if (current?.revision !== draft.revision) {
                const message = "This draft changed while Geo was working. Reload the latest draft before generating again.";
                if (wantsStream) {
                    writeEvent({ type: "error", error: "draft_conflict", message });
                    return reply;
                }
                return reply.code(409).send({ error: "draft_conflict", message, currentRevision: current?.revision });
            }
        }
        if (wantsStream) {
            writeEvent({ type: "result", result: finalResult });
            return reply;
        }
        return finalResult;
    }
    catch (error) {
        request.log.error({ err: error, experienceId }, "Editor AI turn failed");
        const failure = error instanceof Error && error.message.trim() ? error.message : "ai_generation_failed";
        const generation = error instanceof EditorAiTurnError ? error.generation : undefined;
        const failedAt = new Date();
        const writes = [
            db.update(aiToolExecutions).set({ status: abort.signal.aborted ? "cancelled" : "failed", errorCode: error instanceof EditorAiTurnError ? error.code : failure, outputSummary: { logicalAttempts: generation?.logicalAttempts ?? 0, providerHttpAttempts: generation?.httpAttempts ?? 0, phases: generation?.phases, provider: generation?.provider ?? aiProvider.name, model: generation?.model ?? aiProvider.model, durationMs: elapsedMs(), outcome: abort.signal.aborted ? "cancelled" : "failed" }, completedAt: failedAt }).where(eq(aiToolExecutions.id, execution.id)),
        ];
        if (generation && generation.usage.totalTokens > 0)
            writes.push(db.insert(aiProviderUsage).values({ orgId: site.orgId, siteId: site.id, userId, conversationId: conversation.id, provider: generation.provider, model: generation.model, promptTokens: generation.usage.promptTokens, completionTokens: generation.usage.completionTokens, totalTokens: generation.usage.totalTokens }));
        await Promise.all(writes);
        const errorCode = abort.signal.aborted ? "ai_request_cancelled" : error instanceof EditorAiTurnError && error.code === "deadline_exceeded" ? "ai_deadline_exceeded" : "ai_generation_failed";
        const message = abort.signal.aborted ? "The AI request was canceled."
            : error instanceof EditorAiTurnError && error.code === "output_invalid" ? "The generated proposal did not pass the editor checks after the available repairs. Your message was preserved. Try a more focused request."
                : error instanceof EditorAiTurnError && error.code === "candidate_too_large" ? failure
                    : `${failure}. Your message was preserved; please retry.`;
        if (wantsStream) {
            writeEvent({ type: "error", error: errorCode, conversationId: conversation.id, message });
            return reply;
        }
        return reply.code(errorCode === "ai_deadline_exceeded" ? 504 : errorCode === "ai_request_cancelled" ? 499 : 502).send({ error: errorCode, conversationId: conversation.id, message: errorCode === "ai_generation_failed" ? `AI request failed: ${message}` : message });
    }
    finally {
        if (heartbeat)
            clearInterval(heartbeat);
        request.raw.removeListener("aborted", onIncomingAborted);
        reply.raw.removeListener("close", onOutgoingClose);
        if (wantsStream && stream && !terminal)
            stream.end();
    }
}
//# sourceMappingURL=editor-ai-chat.js.map