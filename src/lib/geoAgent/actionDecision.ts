import type { ResponseDecision, UnavailableReason } from "./agent/grounding.js";

export type ActionDecision = {
  intent: "explain" | "locate_element" | "guide_workflow";
  resolution: "model";
  outcome: ResponseDecision["kind"] | "fallback";
  candidateCount: number;
  capability?: "highlight_element" | "start_guide" | "start_task";
  candidate?: string;
  evidenceRef?: string;
  reason?: UnavailableReason | "answer_action_mismatch";
};
