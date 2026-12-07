export type ActionDecision = {
  intent: "explain" | "locate_element" | "guide_workflow";
  resolution: "model";
  candidateCount: number;
  capability?: "highlight_element" | "start_guide" | "start_task";
  candidate?: string;
  evidenceRef?: string;
  reason?: "answer_action_mismatch";
};
