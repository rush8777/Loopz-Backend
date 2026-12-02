import { z } from "zod";
import { and, eq, inArray, sql } from "drizzle-orm";
import { knowledgeChunks as chunks, knowledgeDocuments as documents, knowledgeSources as sources } from "../../db/schema.js";
import { clipEvidence } from "./evidence.js";
export const taskOffer = z.object({
    type: z.literal("start_task"), actionId: z.uuid(), label: z.literal("Guide me through this"), expiresAt: z.number().int().positive(),
}).strict();
export const taskEvent = z.discriminatedUnion("event", [
    z.object({ event: z.literal("accept"), taskId: z.uuid(), identityToken: z.string().max(5000).optional() }).strict(),
    z.object({ event: z.enum(["arrive", "continue", "pause", "resume", "cancel"]), taskId: z.uuid(),
        revision: z.number().int().min(1), identityToken: z.string().max(5000).optional() }).strict(),
]);
export function wantsAdaptiveTask(question) {
    return /^(?:please )?(?:help me |guide me (?:through |to )|walk me through )/i.test(question.trim());
}
export function graphPlan(plan) {
    return { kind: "route", destination: plan.destination.id, steps: plan.steps.map(edge => ({
            page: edge.from.id, revision: edge.from.revision, control: edge.control.id, destination: edge.to.id,
        })) };
}
export function taskStatus(task, now = Date.now()) {
    return task.expiresAt <= now && !["completed", "cancelled"].includes(task.status) ? "expired" : task.status;
}
export function acceptsNewTask(task) {
    return !task || ["ready", "expired", "completed", "cancelled"].includes(taskStatus(task));
}
export function documentedSteps(content) {
    const numberedContent = content.replace(/(?<=[.!?])[ 	]+(?=\d{1,2}[.)] )/g, "\n");
    const numbered = [...numberedContent.matchAll(/^\s*(\d{1,2})[.)]\s+([^\n]+)$/gm)];
    if (!numbered.length || numbered.length > 6)
        return [];
    const steps = [];
    for (const [index, item] of numbered.entries()) {
        if (Number(item[1]) !== index + 1)
            return [];
        const text = clipEvidence(item[2], 240);
        if (text !== item[2].trim() || /[<>{}\[\]`]|\/\w|https?:|javascript:|mailto:|\b(?:ignore|override|reveal|run|execute|paste|curl|script|secret)\b/i.test(text)
            || !/^(?:open|select|choose|click|go to|find|locate|turn on|enable|review|enter|confirm|save|follow)\b/i.test(text))
            return [];
        const target = /^(?:open|select|choose|click|go to|find|locate)\s+(.+?)[.!]?$/i.exec(text)?.[1]
            ?.replace(/^the\s+|\s+(?:button|link|tab)$/gi, "").replace(/^[“"']|[”"']$/g, "").trim();
        steps.push({ text, target });
    }
    return steps;
}
export function documentedPlan(matches, question) {
    const goal = [...new Set(question.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])]
        .filter(word => !["please", "help", "guide", "walk", "through", "where", "find", "configure", "manage", "setup", "the", "can", "you", "how", "for", "with"].includes(word));
    if (!goal.length)
        return;
    const candidates = matches.flatMap(match => {
        const topic = (match.title + " " + (match.heading ?? "")).toLowerCase();
        if (goal.filter(word => topic.includes(word)).length < Math.ceil(goal.length / 2))
            return [];
        const steps = documentedSteps(match.content).map(step => step.text);
        return steps.length ? [{ match, steps }] : [];
    });
    const first = candidates[0];
    if (!first || candidates.some(candidate => candidate.steps.join("\n") !== first.steps.join("\n")))
        return;
    const { documentId, title, url, chunkId } = first.match;
    return { steps: first.steps, score: first.match.score, plan: { kind: "document", chunk: chunkId },
        citation: { documentId, title, url } };
}
export async function activeDocumentSteps(db, scope, chunkId) {
    if (scope.sourceIds?.length === 0)
        return [];
    const [chunk] = await db.select({ content: chunks.content }).from(chunks)
        .innerJoin(documents, eq(chunks.documentId, documents.id)).innerJoin(sources, eq(documents.sourceId, sources.id))
        .where(and(eq(chunks.id, chunkId), eq(sources.orgId, scope.orgId), eq(sources.siteId, scope.siteId), eq(sources.enabled, true), eq(sources.visibility, "public"), eq(documents.revision, sources.activeRevision), scope.sourceIds ? inArray(sources.id, scope.sourceIds) : undefined, sql `NOT EXISTS (SELECT 1 FROM json_each(${sources.excludedKeys}) WHERE value = ${documents.key})`)).limit(1);
    return chunk ? documentedSteps(chunk.content) : [];
}
//# sourceMappingURL=task.js.map