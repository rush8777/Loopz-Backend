import { randomUUID } from "node:crypto";
import { z } from "zod";
export class References {
    entries = new Map();
    keys = new Map();
    add(key, value) {
        const existing = this.keys.get(key);
        if (existing)
            return existing;
        const ref = randomUUID().replaceAll("-", "");
        this.entries.set(ref, value);
        this.keys.set(key, ref);
        return ref;
    }
    get(ref) { return this.entries.get(ref); }
}
export const agentRef = z.string().regex(/^[a-f0-9]{32}$/);
const actionable = z.enum(["locate_element", "guide_workflow"]);
const actionReference = z.discriminatedUnion("type", [
    z.object({ type: z.literal("highlight_element"), target: agentRef, knowledge: agentRef.optional() }).strict(),
    z.object({ type: z.literal("start_guide"), target: agentRef }).strict(),
    z.object({ type: z.literal("start_task"), target: agentRef, knowledge: agentRef.optional(), next: agentRef.optional(), nextCompletion: z.enum(["selected", "manual", "observe"]).optional(), completion: z.enum(["selected", "expanded", "manual", "destination"]).optional() }).strict(),
    z.object({ type: z.literal("prepared"), target: agentRef }).strict(),
]);
const unavailableReason = z.enum(["no_verified_match", "capability_unavailable", "active_guidance", "visitor_ineligible", "execution_unavailable", "knowledge_missing"]);
const answerReason = z.enum(["visitor_requested", "explanation", "conversation"]);
const decision = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("interactive"), intent: actionable, action: actionReference, objective: z.string().trim().min(1).max(300).optional(), mode: z.enum(["guide", "execute"]).optional(), executionUnavailable: z.literal(true).optional() }).strict(),
    z.object({ kind: z.literal("text_only"), reason: answerReason }).strict(),
    z.object({ kind: z.literal("clarification") }).strict(),
    z.object({ kind: z.literal("continuation") }).strict(),
    z.object({ kind: z.literal("guidance_unavailable"), intent: z.enum(["explain", ...actionable.options]),
        reason: unavailableReason, target: actionReference.optional() }).strict(),
]);
const factLine = z.object({ kind: z.enum(["fact", "live"]), text: z.string().trim().min(1).max(600), evidence: z.array(agentRef).min(1).max(4),
    sourceParagraph: z.number().int().min(1).max(32).optional() }).strict();
const line = z.discriminatedUnion("kind", [
    z.object({ kind: z.enum(["greeting", "clarification", "limitation", "transition"]), text: z.string().trim().min(1).max(220) }).strict(), factLine,
    z.object({ kind: z.literal("verified_fact"), evidence: agentRef }).strict(),
]);
const finalResponse = z.object({
    lines: z.array(line).min(1).max(8),
    decision,
}).strict();
const shortText = z.string().trim().min(1).max(220);
const objective = z.string().trim().min(1).max(300);
// Each decision carries its required presentation. Clarification no longer depends
// on a redundant line discriminator. Normalize to the existing internal contract.
const specificResponse = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("answer"), reason: answerReason, lines: z.array(line).min(1).max(8) }).strict(),
    z.object({ kind: z.literal("clarify"), question: shortText,
        candidate: z.object({ label: z.string().trim().min(1).max(100), evidence: agentRef }).strict().optional() }).strict(),
    z.object({ kind: z.literal("guide"), intent: actionable, objective, action: actionReference, offer: shortText, executionUnavailable: z.literal(true).optional() }).strict(),
    z.object({ kind: z.literal("execute"), objective, action: actionReference, offer: shortText }).strict(),
    z.object({ kind: z.literal("insufficient_evidence"), intent: z.enum(["explain", ...actionable.options]), reason: unavailableReason,
        limitation: shortText, target: actionReference.optional(), facts: z.array(factLine).max(4).optional() }).strict(),
    z.object({ kind: z.literal("continuation"), lines: z.array(line).min(1).max(8) }).strict(),
]);
const words = (text) => [...new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
const common = new Set("a an the i you to of in is are am it be on this that and your can please for from with as was by here how which my me currently".split(" "));
const opposite = /\b(?:not|never|without|cannot|disabled|closed|failed|private|unavailable)\b/i;
const conditions = /\b(?:if|unless|only if|provided|requires|with approval)\b/i;
// These terms change what a visitor would do or what the application has done.
const consequential = /\b(?:delete|remove|archive|charge|refund|pay|publish|send|share|export|disable|enable|cancel|completed|succeeded|failed|automatically|always|never|new)\b/gi;
const liveWording = /\b(?:currently|right now|on (?:your|the current) screen|you(?:’|')re on|appears (?:open|closed|enabled|disabled))\b/i;
const unsafeMarkup = /[<>\x00-\x09\x0b-\x1f]|\b(?:https?|javascript|mailto|data):|\]\(|\[\[/iu;
export function supported(text, evidence) {
    const haystack = evidence.map(item => item.text).join(" ");
    const available = words(haystack);
    const significant = words(text).filter(word => !common.has(word) && word.length > 2);
    const numbers = text.match(/\b\d+(?:\.\d+)?\b/g) ?? [];
    const supportedNumbers = haystack.match(/\b\d+(?:\.\d+)?\b/g) ?? [];
    if (numbers.some(value => !supportedNumbers.includes(value)))
        return false;
    if (opposite.test(haystack) !== opposite.test(text))
        return false;
    if (conditions.test(haystack) && !conditions.test(text))
        return false;
    if (evidence.every(item => item.live)) {
        const states = text.toLowerCase().match(/\b(?:open|closed|visible|enabled|disabled|required|completed|cancelled|paused|blocked)\b/g) ?? [];
        if (states.some(state => !available.includes(state)))
            return false;
    }
    const operational = text.toLowerCase().match(consequential) ?? [];
    if (operational.some(term => !available.includes(term)))
        return false;
    const labels = [...text.matchAll(/[“"]([^”"]+)[”"]/gu)].map(match => match[1].toLowerCase());
    if (labels.some(label => !haystack.toLowerCase().includes(label)))
        return false;
    const overlaps = significant.filter(term => available.some(word => word === term ||
        term.length > 4 && word.length > 4 && word.replace(/(?:s|ing|ed)$/, "") === term.replace(/(?:s|ing|ed)$/, ""))).length;
    return overlaps >= Math.min(2, significant.length) && overlaps >= Math.ceil(significant.length * 0.4) && significant.length > 0;
}
export async function validateResponse(raw, evidence, signal, onError) {
    let output;
    const fenced = /^\s*```(?:json)?\s*\n([\s\S]+?)\n\s*```\s*$/i.exec(raw);
    try {
        output = JSON.parse(fenced?.[1] ?? raw);
    }
    catch {
        onError?.("Return a valid JSON object.");
        return undefined;
    }
    const specific = specificResponse.safeParse(output);
    if (specific.success) {
        const value = specific.data;
        if (value.kind === "clarify") {
            if (value.candidate) {
                const proof = evidence.get(value.candidate.evidence);
                const label = value.candidate.label.normalize("NFKC").toLowerCase();
                if (!proof || !proof.text.normalize("NFKC").toLowerCase().includes(label) || !value.question.normalize("NFKC").toLowerCase().includes(label) || proof.current && !await proof.current()) {
                    onError?.("The clarification candidate must match current cited evidence and appear in the question.");
                    return undefined;
                }
            }
            output = { decision: { kind: "clarification" }, lines: [{ kind: "clarification", text: value.question }] };
        }
        else if (value.kind === "guide" || value.kind === "execute") {
            output = { decision: { kind: "interactive", mode: value.kind, intent: value.kind === "execute" ? "guide_workflow" : value.intent,
                    action: value.action, objective: value.objective, ...(value.kind === "guide" && { executionUnavailable: value.executionUnavailable }) },
                lines: [{ kind: "transition", text: value.offer }] };
        }
        else if (value.kind === "answer")
            output = { decision: { kind: "text_only", reason: value.reason }, lines: value.lines };
        else if (value.kind === "insufficient_evidence")
            output = { decision: { kind: "guidance_unavailable", intent: value.intent, reason: value.reason, target: value.target },
                lines: [...(value.facts ?? []), { kind: "limitation", text: value.limitation }] };
        else
            output = { decision: { kind: "continuation" }, lines: value.lines };
    }
    const result = finalResponse.safeParse(output);
    if (!result.success) {
        const issues = (output && typeof output === "object" && "kind" in output && !specific.success ? specific.error : result.error).issues;
        onError?.(issues.slice(0, 3).map(issue => `${issue.path.join(".") || "response"}: ${issue.message}`).join("; "));
        return undefined;
    }
    const approved = new Set();
    const citations = new Map();
    const lines = [];
    const kinds = new Set();
    const freshness = new Map();
    for (const line of result.data.lines) {
        signal.throwIfAborted();
        if (line.kind === "verified_fact") {
            const proof = evidence.get(line.evidence);
            if (result.data.decision.kind !== "text_only" || !proof?.renderedFact || unsafeMarkup.test(proof.renderedFact) || proof.current && !await proof.current())
                continue;
            lines.push(proof.renderedFact);
            kinds.add("fact");
            approved.add(line.evidence);
            continue;
        }
        if (unsafeMarkup.test(line.text))
            continue;
        if (!("evidence" in line)) {
            if (liveWording.test(line.text) || /\b(?:completed|succeeded|saved|sent|deleted|submitted|published)\b/i.test(line.text)
                || line.kind === "clarification" && !/[?？؟]$/.test(line.text))
                continue;
            lines.push(line.text);
            kinds.add(line.kind);
            continue;
        }
        const refs = line.evidence.map(id => evidence.get(id));
        if (refs.some(item => !item))
            continue;
        const found = refs;
        if ((line.kind === "live" || liveWording.test(line.text)) && !found.every(item => item.live))
            continue;
        let rendered = line.text;
        if (line.sourceParagraph !== undefined) {
            // A model can select a complete public source paragraph for a static answer.
            // Only the verbatim passage can bypass the lexical paraphrase gate.
            if (result.data.decision.kind !== "text_only" || line.kind !== "fact" || found.length !== 1)
                continue;
            const quote = found[0].sourceParagraphs?.[line.sourceParagraph - 1];
            if (!quote || unsafeMarkup.test(quote) || liveWording.test(quote) ||
                conditions.test(found[0].text) && !conditions.test(quote))
                continue;
            if (!supported(line.text, found) || !supported(line.text, [{ text: quote }]))
                rendered = quote;
        }
        else if (!supported(line.text, found)) {
            // A definition can be independently supported by a complete paragraph
            // even if unrelated negation elsewhere in the chunk fails the lexical gate.
            // Display the source passage, never an unverified paraphrase. Leave
            // consequential claims and ambiguous matches to the correction round.
            const source = found.length === 1 && found[0];
            if (result.data.decision.kind !== "text_only" || line.kind !== "fact" || !source ||
                (line.text.toLowerCase().match(consequential) ?? []).length)
                continue;
            const paragraphs = source.sourceParagraphs?.filter(quote => !unsafeMarkup.test(quote) && !liveWording.test(quote) && !(quote.toLowerCase().match(consequential) ?? []).length &&
                (!conditions.test(source.text) || conditions.test(quote)) && supported(line.text, [{ text: quote }]));
            if (paragraphs?.length !== 1)
                continue;
            rendered = paragraphs[0];
        }
        for (const item of found)
            if (!freshness.has(item))
                freshness.set(item, !item.current || await item.current());
        if (found.some(item => !freshness.get(item)))
            continue;
        lines.push(rendered);
        kinds.add(line.kind);
        line.evidence.forEach(id => approved.add(id));
        for (const { citation } of found)
            if (citation)
                citations.set(citation.documentId, citation);
    }
    return { message: lines.join("\n"), approved, citations: [...citations.values()],
        decision: result.data.decision, kinds, rejectedLines: result.data.lines.length - lines.length };
}
//# sourceMappingURL=grounding.js.map