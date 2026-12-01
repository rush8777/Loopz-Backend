import { randomBytes } from "node:crypto";
import type { AiProvider } from "../ai/providers/types.js";
import type { SurveyConfig } from "./types.js";
import { surveyConfigSchema } from "./validation.js";

const newId = (prefix: string) => `${prefix}_${randomBytes(10).toString("hex")}`;

export function validateSurveyProposal(current: SurveyConfig, proposal: unknown): SurveyConfig {
  const candidate = surveyConfigSchema.parse(proposal);
  if (candidate.presentation !== "structured") throw new Error("Expected structured survey presentation.");
  const previousSteps = new Set(current.steps.map(step => step.id));
  const previousQuestions = new Map(current.steps.flatMap(step => step.questions.map(question => [question.id, question] as const)));
  const steps = new Map(candidate.steps.map(step => [step.id, retainOrAllocate(step.id, previousSteps, "step")]));
  const questions = new Map(candidate.steps.flatMap(step => step.questions.map(question => [
    question.id, retainOrAllocate(question.id, previousQuestions, "question"),
  ] as const)));
  const options = new Map<string, Map<string, string>>();
  for (const step of candidate.steps) {
    for (const question of step.questions) {
      if (!("options" in question)) continue;
      const previous = previousQuestions.get(question.id);
      const known = new Set(previous && "options" in previous ? previous.options.map(option => option.id) : []);
      options.set(question.id, new Map(question.options.map(option => [option.id, retainOrAllocate(option.id, known, "option")])));
    }
  }
  const destination = (id: string) => id === "submit" ? id : steps.get(id)!;
  return surveyConfigSchema.parse({
    ...candidate,
    steps: candidate.steps.map(step => ({
      ...step, id: steps.get(step.id)!,
      questions: step.questions.map(question => ({
        ...question, id: questions.get(question.id)!,
        ...("options" in question ? { options: question.options.map(option => ({ ...option, id: options.get(question.id)!.get(option.id)! })) } : {}),
      })),
      branching: step.branching && {
        rules: step.branching.rules.map(rule => ({
          ...rule, questionId: questions.get(rule.questionId)!, nextStepId: destination(rule.nextStepId),
          value: typeof rule.value === "string" ? options.get(rule.questionId)?.get(rule.value) ?? rule.value : rule.value,
        })),
        defaultNextStepId: step.branching.defaultNextStepId && destination(step.branching.defaultNextStepId),
      },
    })),
  });
}

function retainOrAllocate(id: string, known: { has(id: string): boolean }, prefix: string): string {
  if (known.has(id)) return id;
  if (!id.startsWith("new_")) throw new Error("Retain existing IDs and use new_ IDs for newly added items.");
  return newId(prefix);
}

export async function generateSurveyProposal(provider: AiProvider, current: SurveyConfig, request: string, signal: AbortSignal): Promise<SurveyConfig> {
  const system = `Return one complete structured survey JSON object, with the same shape as the current survey.
Preserve existing step, question, and option IDs. Use distinct new_ IDs for new items and refer to those IDs in rules.
Steps require id, content {heading, body}, and questions. Questions require id, label, type, and may specify required.
Types: single_choice and multiple_choice use options [{id,label}], short_text and long_text support placeholder and maxLength,
rating requires integer min and max (0–100, at most 21 choices), and nps uses 0–10.
Branching uses {rules:[{questionId,operator,value?,nextStepId}],defaultNextStepId?}. Operators are equals, not_equals,
includes (multiple choice), gte/lte (numeric), and answered (no value). Use questions on the same step, and later steps or submit as destinations.
Use plain text. Limit steps and questions to 20 each, and rules to 10 per step. Omit layout and style fields.`;
  let feedback = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await provider.generate({ system, prompt: JSON.stringify({ current, request, feedback }), maxOutputTokens: 8000, signal });
    try {
      if (result.text.length > 48_000) throw new Error("Proposal exceeds the response limit.");
      return validateSurveyProposal(current, JSON.parse(result.text.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/, "")));
    } catch (error) {
      feedback = error instanceof Error ? error.message.slice(0, 1500) : "Invalid survey.";
    }
  }
  throw new Error("The proposal did not pass the survey checks. Try a more focused request.");
}
