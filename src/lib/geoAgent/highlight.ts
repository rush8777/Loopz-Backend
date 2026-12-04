import { isLocationWording } from "./intent.js";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { env } from "../../config.js";
import type { InterfaceElement } from "../interfaceKnowledge/contracts.js";

export const highlightAction = z.object({
  type: z.literal("highlight_element"), actionId: z.uuid(),
  label: z.literal("Show me where"), expiresAt: z.number().int().positive(),
}).strict();
export type HighlightAction = z.infer<typeof highlightAction>;
export const highlightRoles = new Set(["button", "link", "tab", "menuitem", "combobox", "textbox", "checkbox", "radio", "switch", "option"]);

export function canHighlight(element: InterfaceElement) {
  return element.readable && highlightRoles.has(element.role);
}

export function highlightId(binding: {
  turn: string; owner: string; widgetVersion: string; page: string; revision: string;
  element: string; expiresAt: number;
}) {
  const hash = createHmac("sha256", env.JWT_SECRET).update("movcues/highlight/v1\0").update(JSON.stringify(binding)).digest();
  hash[6] = (hash[6] & 15) | 64;
  hash[8] = (hash[8] & 63) | 128;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isLocationQuestion(question: string) {
  const request = question.trim();
  if (/^(?:please )?use (?:the )?show me (?:where )?(?:(?:guidance )?skill )?to (?:locate|find|highlight)\b/i.test(request)) return true;
  return isLocationWording(request) || /^(?:where\b|show me where\b|how (?:do|can|should) (?:i|we)\b|how to\b)/i.test(request);
}
