import { z } from "zod";

const bounded = (length: number) => z.string().trim().min(1).max(length)
  .refine(text => !/[\u0000-\u001f\u007f<>]/.test(text), "Use plain text");
export const skillMetadata = z.object({
  name: bounded(100),
  description: bounded(500),
  intentExamples: z.array(bounded(140)).min(1).max(8),
  keywords: z.array(bounded(45)).max(15).default([]),
  preconditions: z.array(bounded(160)).max(8).default([]),
  completionEvidence: bounded(160).optional(),
}).strict();

export const skillPagePath = z.string().max(300).regex(/^\/(?!\/)[^?#\\\s\u0000-\u001f]*$/u)
  .refine(path => new URL(path, "https://skill.invalid").pathname === path, "Use a canonical page path");

const instructions = z.string().trim().min(1).max(2400)
  .refine(text => !/[\u0000-\u0008\u000b-\u001f\u007f<>]/.test(text), "Use plain text");
export const interactionScope = z.object({
  page: skillPagePath,
  targetId: bounded(100),
  operation: z.enum(["click", "type", "select", "navigate"]),
  reviewed: z.literal(true).optional(),
  interfaceRevision: z.string().max(100).optional(),
  semanticReview: z.object({ basis: z.string().regex(/^[a-f0-9]{32}$/), quote: z.string().min(8).max(480) }).strict().optional(),
  allowedValues: z.array(bounded(160)).max(12).default([]),
  valuePolicy: z.enum(["visitor_text", "visitor_number", "visitor_choice", "visitor_checkbox", "checkbox_state"]).optional(),
  inputName: bounded(160).optional(),
}).strict().superRefine((scope, ctx) => {
  const requiresValue = scope.operation === "type" || scope.operation === "select";
  if (!requiresValue && (scope.allowedValues.length || scope.valuePolicy || scope.inputName)) {
    ctx.addIssue({ code: "custom", path: ["allowedValues"], message: "Specify allowed values for text and option entry only" });
  }
});

export const workflowPlanningContext = (workflow: {
  instructions: string; metadata: { preconditions: string[] }; requiredInputs: string[];
  expectedOutcome: string; handoffConditions: string[];
}) => ({
  instructions: workflow.instructions,
  preconditions: workflow.metadata.preconditions,
  requiredInputs: workflow.requiredInputs,
  expectedOutcome: workflow.expectedOutcome,
  handoffConditions: workflow.handoffConditions,
});

export const naturalLanguageSkill = z.object({
  metadata: skillMetadata,
  instructions,
  pages: z.array(skillPagePath).max(12).default([]),
  mode: z.enum(["guide", "execute"]).default("guide"),
  scope: z.array(interactionScope).max(16).default([]),
  requiredInputs: z.array(bounded(160)).max(8).default([]),
  expectedOutcome: bounded(300),
  evidence: z.object({
    recording: z.object({ id: bounded(100), revision: z.number().int().nonnegative(), targets: z.number().int().min(0).max(20) }).strict().optional(),
    proposals: z.array(z.object({ targetId: bounded(100).optional(), label: bounded(160), page: bounded(350).refine(path => path.startsWith("/") && !path.startsWith("//") && !path.includes("?")),
      operation: z.enum(["click", "type", "select", "navigate"]).optional(), issue: bounded(200).optional(),
      status: z.enum(["proposed", "semantic_review_required", "unavailable"]).optional() }).strict()).max(100),
  }).strict().optional(),
  completionEvents: z.array(z.string().max(80).regex(/^[\w.:-]+$/u)).max(8).default([]),
  handoffConditions: z.array(bounded(160)).max(8).default([]),
}).strict().refine(workflow => Buffer.byteLength(JSON.stringify(workflowPlanningContext(workflow))) <= 2400, {
  path: ["instructions"], message: "Shorten the instructions, conditions or expected outcome to fit the planning budget",
});
export type NaturalLanguageSkill = z.infer<typeof naturalLanguageSkill>;

export const skillRegistration = z.object({ enabled: z.boolean(), metadata: skillMetadata.optional() }).strict()
  .refine(value => !value.enabled || !!value.metadata, "Review metadata before enabling the skill");

export const skillRecommendation = z.discriminatedUnion("decision", [
  z.object({ schemaVersion: z.literal(1), decision: z.literal("recommend_skill"), skillId: z.string(), skillVersionId: z.string(), reason: z.string().max(160) }).strict(),
  z.object({ schemaVersion: z.literal(1), decision: z.enum(["answer_only", "clarify", "insufficient_evidence"]) }).strict(),
]);

export type SkillMetadata = z.infer<typeof skillMetadata>;
export type SkillRegistration = z.infer<typeof skillRegistration>;
export type SkillRecommendation = z.infer<typeof skillRecommendation>;
export const skillSelection = z.array(z.string().min(1).max(64)).max(500).default([]).transform(ids => [...new Set(ids)]);

export type SkillDiagnostics = {
  recommendation: SkillRecommendation;
  retrievalMs: number;
  eligibleCount: number;
  embeddingTokens: number;
  degraded: boolean;
  agent?: {
    executionId: string; provider: string | null; model: string | null; flags: string[];
    providerCalls: number; providerMs?: number; knowledgeMs?: number; toolCalls: number; tools: { name: string; arguments: string[]; durationMs: number;
      resultCount?: number; error?: string; cached?: boolean }[];
    fallbackReason?: string; firstDeltaMs: number | null; firstActionMs?: number | null; totalMs: number; inputTokens: number;
    localTrace?: import("../geoAgent/localTrace.js").GeoLocalTrace["events"];
    outputTokens: number; totalTokens: number; embeddingTokens: number; embeddingCalls: number; cachedInputTokens?: number;
  };
  action?: import("../geoAgent/actionDecision.js").ActionDecision & { issued: boolean; rejectedAtIssuance?: boolean };
};
