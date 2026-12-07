import type { EditorAiProgress, EditorProposal } from "./editor.js";

export const EDITOR_AI_STREAM_MEDIA_TYPE = "application/x-ndjson";

export type EditorAiStreamEvent =
  | ({ type: "progress"; requestId: string; sequence: number; elapsedMs: number } & EditorAiProgress)
  | { type: "heartbeat"; requestId: string; sequence: number; elapsedMs: number }
  | { type: "candidate"; requestId: string; sequence: number; elapsedMs: number; id: string; revision: number; proposal: EditorProposal; targets: Array<{ key: string; stepId?: string }> }
  | { type: "result"; requestId: string; sequence: number; elapsedMs: number; result: { conversationId: string; revision: number; markdown: string; proposal: unknown | null; verification?: "passed" | "unavailable" } }
  | { type: "error"; requestId: string; sequence: number; elapsedMs: number; error: string; message: string; conversationId?: string };

export type EditorAiStreamEventInput = EditorAiStreamEvent extends infer Event
  ? Event extends EditorAiStreamEvent ? Omit<Event, "requestId" | "sequence" | "elapsedMs"> : never
  : never;

export function editorAiStreamFrame(event: EditorAiStreamEvent): string {
  return `${JSON.stringify(event)}\n`;
}
