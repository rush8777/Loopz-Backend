import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DbExecutor } from "../../db/client.js";
import { geoAgentConversations as conversations } from "../../db/schema.js";
import { devInterfaceRoute, MAX_SCREEN_BYTES, observationInput, type InterfaceDefinition } from "./contracts.js";
import { isInterfaceDevUrl } from "./pageUrl.js";

type Conversation = typeof conversations.$inferSelect;
export const SCREEN_CONSENT_MS = 20 * 60_000;
export const SCREEN_TICKET_MS = 15_000;
const reference = (ticket: string, id: string) => createHash("sha256").update(JSON.stringify([ticket, id])).digest("hex").slice(0, 32);
const devObservationInput = observationInput.extend({ page: devInterfaceRoute });

export async function consumeScreen(
  db: DbExecutor, conversation: Pick<Conversation, "id" | "screenAccess" | "guidanceRevokedAt">, raw: unknown,
  page: { id: string; route: string; launchUrl: string; revision: string; active: InterfaceDefinition }, requestId: string, now: number,
) {
  const access = conversation.screenAccess;
  if (!access || !raw || conversation.guidanceRevokedAt || !page.active.liveEnabled || access.pageId !== page.id
    || access.expiresAt <= now || access.revision !== page.revision || !access.ticket || !access.ticketExpiresAt || access.ticketExpiresAt <= now
    || access.requestId !== requestId || Buffer.byteLength(JSON.stringify(raw), "utf8") > MAX_SCREEN_BYTES) return undefined;
  // Select the schema from the registered launch URL. The visitor's reported
  // route is untrusted and cannot opt in to the development schema.
  const input = isInterfaceDevUrl(new URL(page.launchUrl)) ? devObservationInput : observationInput;
  const parsed = input.safeParse(raw);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  if (data.ticket !== access.ticket || data.page !== page.route || data.revision !== page.revision
    || data.capturedAt < now - SCREEN_TICKET_MS || data.capturedAt > now + 1000) return undefined;

  const permitted = new Map(page.active.elements.filter(element => element.readable).map(element => [reference(data.ticket, element.id), element]));
  const seen = new Set<string>();
  const elements: typeof data.elements = [];
  for (const element of data.elements) {
    const approved = permitted.get(element.id);
    if (!approved || seen.has(element.id) || data.complete === false && !approved.selectors.length) return undefined;
    if (element.required !== undefined && !["textbox", "combobox", "checkbox", "radio"].includes(approved.role)) return undefined;
    if (element.expanded !== undefined && !["menu", "menuitem", "button", "combobox", "textbox", "tab", "link"].includes(approved.role)) return undefined;
    if (element.enabled !== undefined && ["navigation", "heading", "table", "form", "note", "option", "menu", "dialog"].includes(approved.role)) return undefined;
    seen.add(element.id);
    elements.push({ ...element, id: approved.id });
  }
  if (data.structure?.length && page.active.mode !== "live") return undefined;
  const [updated] = await db.update(conversations).set({ screenAccess: {
    consent: access.consent, pageId: access.pageId, revision: access.revision, expiresAt: access.expiresAt,
    ...(access.scope && { scope: access.scope }),
  } }).where(and(eq(conversations.id, conversation.id), sql`json_extract(${conversations.screenAccess}, '$.ticket') = ${access.ticket}`))
    .returning({ id: conversations.id });
  return updated ? { elements, structure: data.structure ?? [] } : undefined;
}

export function readPolicy(page: { route: string; revision: string; active: InterfaceDefinition }, ticket: string) {
  return { page: page.route, revision: page.revision, mode: page.active.mode,
    elements: page.active.elements.filter(element => element.readable)
      .map(({ id, role, label, selectors, container }) => ({ id: reference(ticket, id), role, label, selectors, container })) };
}
