import { z } from "zod";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbExecutor } from "../../db/client.js";
import { knowledgeChunks as chunks, knowledgeDocuments as documents, knowledgeSources as sources } from "../../db/schema.js";
import type { NavigationPlan } from "../interfaceKnowledge/navigation.js";
import { clipEvidence } from "./evidence.js";

type LinkStep = { page: string; revision: string; control: string; destination: string };
export type WorkflowStep = { page: string; revision: string; control: string; instruction: string; confirmValue?: true; knowledge?: string; pendingReveal?: { label: string; role: string; action: number; completion: "selected" | "manual" | "observe" }; temporary?: Pick<import("../interfaceKnowledge/contracts.js").InterfaceElement, "label" | "role" | "container" | "selectors">;
  completion: { type: "manual" | "observe" | "selected" | "expanded" | "local_value" | "explore" } | { type: "visitor_value"; skill: import("../skills/execution.js").ExecutionSkill; value: string } | { type: "review_arrival"; destination: string; destinationRevision: string } | { type: "reviewed_value"; skill: import("../skills/execution.js").ExecutionSkill } | { type: "visible"; target: string } | { type: "route"; destination: string } };
export type TaskPlan = { kind: "workflow"; steps: WorkflowStep[]; execution?: import("../skills/execution.js").ExecutionSkill; partial?: boolean; location?: boolean; review?: { page?: string; revision?: string; instruction: string } } | { kind: "route"; destination: string; steps: LinkStep[] } | { kind: "document"; chunk: string };
export type AdaptiveTask = {
  schemaVersion: 1;
  id: string;
  goal: string;
  request?: string;
  plan: TaskPlan;
  revision: number;
  step: number;
  status: "ready" | "guiding" | "paused" | "blocked" | "completed" | "cancelled";
  expiresAt: number;
  expectedPage?: string;
  reviewPending?: true;
  executionConsent?: string;
  pendingValue?: { step: number; target: string; pageRevision: string; consent: string; value: string };
  operation?: { id: string; step: number; revision: number; page: string; pageRevision: string; target: string;
    action: "click" | "type" | "select" | "navigate"; consent: string; policyRevision?: string; binding?: string; explorePath?: string; expiresAt: number; state: "claimed" | "unknown" };
  extension?: { attempts: number; pending?: string; until?: number };
};
export function explicitNumericValue(question: string, value: string) {
  if (!/^\d{1,12}(?:\.\d{1,4})?$/.test(value)) return false;
  return (question.match(/\d+(?:,\d{3})*(?:\.\d+)?/g) ?? []).some(candidate => candidate.replace(/,/g, "") === value);
}

export const taskOffer = z.object({
  type: z.literal("start_task"), actionId: z.uuid(), label: z.enum(["Guide me through this", "Allow Geo to act"]), expiresAt: z.number().int().positive(),
}).strict();
export type TaskOffer = z.infer<typeof taskOffer>;

export const taskEvent = z.discriminatedUnion("event", [
  z.object({ event: z.literal("accept"), taskId: z.uuid(), executionConsent: z.literal(true).optional(), identityToken: z.string().max(5000).optional() }).strict(),
  z.object({ event: z.literal("clarify"), taskId: z.uuid(), revision: z.number().int().min(1),
    clarificationId: z.string().max(100), choice: z.enum(["approved", "manual", "visitor"]), value: z.string().max(160).optional(),
    identityToken: z.string().max(5000).optional() }).strict(),
  z.object({ event: z.literal("claim_operation"), taskId: z.uuid(), revision: z.number().int().min(1),
    explorePath: z.string().max(180).optional(), identityToken: z.string().max(5000).optional() }).strict(),
  z.object({ event: z.literal("operation_result"), taskId: z.uuid(), revision: z.number().int().min(1),
    operationId: z.uuid(), outcome: z.enum(["verified", "unknown"]), identityToken: z.string().max(5000).optional() }).strict(),
  z.object({ event: z.literal("observe"), taskId: z.uuid(), revision: z.number().int().min(1),
    identityToken: z.string().max(5000).optional(), operationId: z.uuid().optional(), actionId: z.uuid(), requestId: z.uuid(), screen: z.unknown(),
  }).strict(),
  z.object({ event: z.literal("located"), taskId: z.uuid(), revision: z.number().int().min(1), actionId: z.uuid(),
    identityToken: z.string().max(5000).optional() }).strict(),
  z.object({ event: z.literal("extend"), taskId: z.uuid(), revision: z.number().int().min(1),
    identityToken: z.string().max(5000).optional(), requestId: z.uuid(), screen: z.unknown() }).strict(),
  z.object({ event: z.literal("arrive"), taskId: z.uuid(), revision: z.number().int().min(1),
    identityToken: z.string().max(5000).optional(),
    activation: z.object({ actionId: z.uuid(), source: z.url().max(2000) }).strict().optional(),
  }).strict(),
  z.object({ event: z.enum(["continue", "pause", "resume", "cancel", "take_control", "sync"]), taskId: z.uuid(),
    revision: z.number().int().min(1), identityToken: z.string().max(5000).optional() }).strict(),
]);

export function taskClarification(task: AdaptiveTask, value: string | undefined, rule?: import("../skills/execution.js").ExecutionScope) {
  const step = task.plan.kind === "workflow" && task.plan.steps[task.step];
  if (!step) return;
  const id = `${task.id}:${task.step}:${task.revision}`;
  if (step.completion.type === "explore" && step.confirmValue) {
    return { id, prompt: "Follow this link to an unregistered page in the same section?",
      choices: [{ id: "approved", label: "Follow link" }, { id: "manual", label: "Stop here" }] };
  }
  if (rule?.valuePolicy?.startsWith("visitor_")) {
    if (typeof value === "string") return;
    const choices: { id: string; label: string; value?: string }[] = [];
    if (rule.valuePolicy === "visitor_checkbox") choices.push({ id: "visitor", label: "Check", value: "true" }, { id: "visitor", label: "Uncheck", value: "false" });
    else if (rule.valuePolicy === "visitor_choice") choices.push(...rule.allowedValues.map(value => ({ id: "visitor", label: value, value })));
    choices.push({ id: "manual", label: "I’ll enter it myself" });
    return { id, prompt: `Provide ${rule.inputName ?? "the value for this step"}.`, choices,
      ...(rule.valuePolicy === "visitor_text" || rule.valuePolicy === "visitor_number" ? { input: { type: rule.valuePolicy === "visitor_number" ? "number" as const : "text" as const, maxLength: 160 } } : {}) };
  }
  if (!step.confirmValue || typeof value !== "string") return;
  return { id: `${task.id}:${task.step}:${task.revision}`, prompt: "Which value should this step use?",
    choices: [{ id: "approved", label: `Use “${value}”` }, { id: "manual", label: "I’ll enter it myself" }] };
}

export function graphPlan(plan: NavigationPlan): TaskPlan {
  return { kind: "route", destination: plan.destination.id, steps: plan.steps.map(edge => ({
    page: edge.from.id, revision: edge.from.revision, control: edge.control.id, destination: edge.to.id,
  })) };
}

export function taskStatus(task: AdaptiveTask, now = Date.now()) {
  return task.expiresAt <= now && !["completed", "cancelled"].includes(task.status) ? "expired" as const : task.status;
}

export function acceptsNewTask(task: AdaptiveTask | null) {
  return !task || task.plan.kind === "workflow" && task.plan.location === true || ["ready", "expired", "completed", "cancelled"].includes(taskStatus(task));
}

type Instruction = { text: string; target?: string };

export function documentedSteps(content: string): Instruction[] {
  const numberedContent = content.replace(/(?<=[.!?])[ 	]+(?=\d{1,2}[.)] )/g, "\n");
  const numbered = [...numberedContent.matchAll(/^\s*(\d{1,2})[.)]\s+([^\n]+)$/gm)];
  if (!numbered.length || numbered.length > 6) return [];
  const steps: Instruction[] = [];
  for (const [index, item] of numbered.entries()) {
    if (Number(item[1]) !== index + 1) return [];
    const text = clipEvidence(item[2], 240);
    if (text !== item[2].trim() || /[<>{}\[\]`]|\/\w|https?:|javascript:|mailto:|\b(?:ignore|override|reveal|run|execute|paste|curl|script|secret)\b/i.test(text)
      || !/^(?:open|select|choose|click|go to|find|locate|turn on|enable|review|enter|confirm|save|follow)\b/i.test(text)) return [];
    const target = /^(?:open|select|choose|click|go to|find|locate)\s+(.+?)[.!]?$/i.exec(text)?.[1]
      ?.replace(/^the\s+|\s+(?:button|link|tab)$/gi, "").replace(/^[“"']|[”"']$/g, "").trim();
    steps.push({ text, target });
  }
  return steps;
}

export async function activeDocumentSteps(db: DbExecutor, scope: { orgId: string; siteId: string; sourceIds?: string[] }, chunkId: string) {
  if (scope.sourceIds?.length === 0) return [];
  const [chunk] = await db.select({ content: chunks.content }).from(chunks)
    .innerJoin(documents, eq(chunks.documentId, documents.id)).innerJoin(sources, eq(documents.sourceId, sources.id))
    .where(and(eq(chunks.id, chunkId), eq(sources.orgId, scope.orgId), eq(sources.siteId, scope.siteId), eq(sources.enabled, true),
      eq(sources.visibility, "public"), eq(documents.revision, sources.activeRevision),
      scope.sourceIds ? inArray(sources.id, scope.sourceIds) : undefined,
      sql`NOT EXISTS (SELECT 1 FROM json_each(${sources.excludedKeys}) WHERE value = ${documents.key})`)).limit(1);
  return chunk ? documentedSteps(chunk.content) : [];
}
