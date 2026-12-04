import { z } from "zod";
import type { GeoIntent } from "./intent.js";

const lines = z.array(z.string().max(2200)).max(12);
const proposal = z.object({
  type: z.enum(["highlight_element", "start_guide", "start_task"]),
  candidateRef: z.string().regex(/^(?:I|S|T)[1-9]\d?$/),
}).strict();
const envelope = z.object({ lines, schemaVersion: z.literal(1).optional(), intent: z.unknown().optional(), proposal: z.unknown().optional() });

export type ActionCapability = z.infer<typeof proposal>["type"];
export type ActionDecision = {
  intent: GeoIntent;
  resolution: "deterministic" | "model";
  candidateCount: number;
  capability?: ActionCapability;
  candidate?: string;
  evidenceRef?: string;
  reason?: "ambiguous_target" | "insufficient_interface_evidence" | "guidance_rejected" | "invalid_candidate_reference" | "unsupported_action_proposal" | "answer_action_mismatch";
};

export const DECISION_INSTRUCTIONS = `Return a JSON object with schemaVersion 1, intent, and a lines array of cited answer strings. You may include one proposal object with type and candidateRef, copied from the supplied candidates. Use locate_element for pointing to a control, and guide_workflow for an eligible walkthrough or an existing task plan. Consider conversational wording, missing punctuation and recent context. Choose a proposal only when it matches the visitor's actual objective. Never substitute a parent for a missing child. Ask for clarification by omitting a proposal when candidates are ambiguous. Respect requests to avoid guidance. Candidate references are opaque; never invent one. For a clear proposal with no suitable cited sentence, return an empty lines array. The server can render the introduction from approved evidence.`;

export function readActionDecision(output: string) {
  try {
    const parsed = envelope.safeParse(JSON.parse(output));
    if (!parsed.success) return;
    const action = proposal.safeParse(parsed.data.proposal);
    return { lines: parsed.data.lines, intent: parsed.data.intent, proposal: action.success ? action.data : undefined,
      invalidProposal: parsed.data.proposal !== undefined && !action.success };
  } catch {
    return;
  }
}
