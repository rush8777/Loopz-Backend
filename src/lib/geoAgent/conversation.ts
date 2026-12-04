import { interfaceChoicesSchema } from "./intent.js";
import { z } from "zod";
import { clarificationChoice, contextualSkillQuery, skillClarificationPrefix } from "../skills/ranking.js";

const skillReference = z.object({
  id: z.string().min(1).max(64), versionId: z.string().min(1).max(64), name: z.string().min(1).max(100),
});
const contextSchema = z.object({
  schemaVersion: z.literal(1),
  goal: z.string().max(1000).optional(),
  pending: z.array(skillReference).min(2).max(3).optional(),
  pendingUntil: z.number().positive().finite().optional(),
  selected: skillReference.optional(),
  interfaceChoices: interfaceChoicesSchema.optional(),
  response: z.enum(["answer", "clarification", "redirect", "fallback"]),
});
export type GeoConversationContext = z.infer<typeof contextSchema>;
export type SkillReference = z.infer<typeof skillReference>;
export type GeoHistoryTurn = { question: string; message: string; createdAt?: Date; context?: unknown };

const ORDINALS = ["first", "second", "third"];
export const MAX_CHOICE_AGE_MS = 15 * 60 * 1000;
const cancelled = /^(?:please\s+)?(?:cancel(?: (?:it|that|this|the request|the guide|the walkthrough))?|never ?mind|forget (?:it|that)|none(?: of (?:these|those|them))?|neither|stop|no thanks)[.!\s]*$/i;

function choose(question: string, choices: SkillReference[]) {
  const reply = question.toLowerCase().replace(/[.!?,]/g, " ").replace(/\s+/g, " ").trim();
  const number = reply.match(/^(?:(?:i(?:'ll| will) (?:take|choose)|i want|go with|select|choose|pick) )?(?:the )?(?:option |number )?(first|second|third|fourth|1st|2nd|3rd|4th|[0-9])(?: one| option)?(?: please)?$/);
  if (number) {
    const index = ORDINALS.indexOf(number[1]);
    return choices[index >= 0 ? index : Number.parseInt(number[1], 10) - 1] ?? null;
  }
  if (/\b(?:not|never|instead of|rather than)\b/i.test(reply)) return undefined;
  const unwrapped = reply.replace(/^(?:actually )?(?:i (?:want|need)(?: help)?(?: to| with)?|go with|please|can you (?:show me(?: how to)?|help me(?: with)?)|let(?:'s| us)|show me(?: how to)?|choose|select) /, "")
    .replace(/ (?:please|instead|is what i need)$/, "");
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const match = choices.filter(choice => {
    const name = choice.name.toLowerCase();
    if (reply === name || unwrapped === name) return true;
    const parts = words(unwrapped).filter(word => !["a", "an", "the", "to"].includes(word));
    const nameParts = words(name);
    return (parts.length === 1 && parts[0] === nameParts[0])
      || (parts.length === nameParts.length && parts.every((part, index) => part === nameParts[index]));
  });
  return match.length === 1 ? match[0] : undefined;
}

type ResolvedTurn = {
  query: string; goal: string; selected?: SkillReference;
  intervention?: "cancel" | "expired" | "clarify" | "unresolved";
  missingContext?: boolean;
  pending?: SkillReference[];
  pendingUntil?: number;
};

export function resolveGeoTurn(question: string, history: GeoHistoryTurn[], now = Date.now()): ResolvedTurn {
  const prior = history.at(-1);
  const parsed = contextSchema.safeParse(prior?.context);
  const previous = parsed.success ? parsed.data : undefined;
  const recent = !prior?.createdAt || now - prior.createdAt.getTime() <= MAX_CHOICE_AGE_MS;
  const result = { query: question, goal: question.trim().slice(0, 1000) };
  if (cancelled.test(question.trim())) return { ...result, intervention: "cancel" as const };

  if (previous?.pending) {
    const selected = choose(question, previous.pending);
    const live = recent && (!previous.pendingUntil || now <= previous.pendingUntil);
    if (selected) return live
      ? { query: selected.name, goal: selected.name, selected }
      : { ...result, intervention: "expired" as const };
    if (selected === null || previous.goal?.toLowerCase() === question.trim().toLowerCase()
      || /^(?:yes|no|either|i don['’]t know|can you help|what do you mean|(?:the )?(?:last|fourth|other) one)[?.!\s]*$/i.test(question.trim())) {
      if (!live) return { ...result, intervention: "expired" };
      if (previous.response === "redirect") return { ...result, intervention: "unresolved" };
      return { ...result, goal: previous.goal ?? result.goal, intervention: "clarify",
        pending: previous.pending, pendingUntil: previous.pendingUntil };
    }
  } else if (!previous && recent) {
    const legacy = clarificationChoice(question, prior?.message);
    if (legacy) return { query: legacy, goal: legacy };
  }

  const goal = previous?.goal ?? (previous?.response !== "redirect" ? prior?.question : undefined);
  const followUp = contextualSkillQuery(question, goal);
  const referential = /^(?:(?:and |but )?(?:how|what|where|why|can|could|does|will|should)\b)[^.!?]{0,75}\b(?:it|them|that|this|these|one)(?:\s+(?:work|works|next|mean|matter|not working|failing|again|here|now|cost|costs))?[?!. ]*$/i.test(question)
    && !/\b(?:instead|different|actually|new topic)\b/i.test(question);
  if (recent && followUp !== question) return { query: followUp, goal: followUp, selected: previous?.selected };
  if (referential) {
    if (goal && recent && previous?.response !== "redirect") return { query: `${question}\n${goal.slice(0, 450)}`, goal };
    return { ...result, missingContext: true };
  }
  const bareFollowUp = contextualSkillQuery(question, "context") !== question;
  return { ...result, ...(bareFollowUp ? { missingContext: true } : {}) };
}

export function seenClarification(history: GeoHistoryTurn[], names: string[]) {
  const prompt = skillClarificationPrefix + names.join(" / ") + ".";
  return history.some(turn => turn.message === prompt);
}
