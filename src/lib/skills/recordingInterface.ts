import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db, DbExecutor } from "../../db/client.js";
import { experiences, guideCaptureCheckpoints, interfacePages, sites } from "../../db/schema.js";
import { runEntitlementTransaction } from "../../db/transaction.js";
import { MAX_ELEMENTS, interfaceDefinition, interfaceElement, staticLocator, routeOverlaps, type InterfaceElement } from "../interfaceKnowledge/contracts.js";
import { interfaceSiteOrigin, validInterfaceSample } from "../interfaceKnowledge/pageUrl.js";
import { pageScope } from "../interfaceKnowledge/registry.js";
import type { KnowledgeScope } from "../knowledge/retrieval.js";

import type { CaptureCheckpoint } from "../experiences/guideCapture.js";

type RecordedControl = { page: string; element: InterfaceElement };
type Recording = { id: string; owner: string; revision: number };

// Share the scanner's role and locator contracts between finish and regeneration.
export function captureRole(item: CaptureCheckpoint["targets"][number]) {
  const { role, tagName } = item.target;
  const inputType = item.semantics?.inputType;
  if ((role === "input" || tagName === "input") && (inputType === "radio" || inputType === "checkbox")) return inputType;
  if (role === "textarea" || tagName === "textarea" || (role === "input" || tagName === "input") && item.semantics?.kind === "text_input") return "textbox";
  if (role === "select" || tagName === "select") return "combobox";
  return role ?? (/^h[1-6]$/.test(tagName) ? "heading" : undefined);
}

export function recordedDraftControl(item: CaptureCheckpoint["targets"][number]): RecordedControl | undefined {
  if (item.semantics?.disabled || ["password", "hidden", "file", "email", "tel"].includes(item.semantics?.inputType ?? "")) return;
  const role = captureRole(item);
  const stable = [...new Set([item.target.primarySelector, ...item.target.fallbackSelectors])]
    .filter(selector => staticLocator.safeParse(selector).success).slice(0, 3).sort();
  const element = interfaceElement.safeParse({ id: randomUUID(), role, category: role === "link" ? "Navigation" :
    ["textbox", "checkbox", "radio", "combobox"].includes(role ?? "") ? "Forms" : "Controls",
    label: item.target.label, description: "", readable: false, selectors: stable });
  return element.success ? { page: item.target.targetContext.pagePath, element: element.data } : undefined;
}

// Only additive review drafts. Never change an active revision, consent, page
// eligibility or execution permissions; never infer destinations from recordings.
export async function registerRecordedControls(db: Db, scope: KnowledgeScope, recording: Recording, controls: RecordedControl[]) {
  if (!controls.length) return new Map<number, string>();
  return runEntitlementTransaction(db, tx => registerRecordedControlsInTransaction(tx, scope, recording, controls));
}

export async function registerRecordedControlsInTransaction(tx: DbExecutor, scope: KnowledgeScope, recording: Recording, controls: RecordedControl[]) {
  const registered = new Map<number, string>();
  const [source] = await tx.select({ url: experiences.buildUrl }).from(experiences)
    .innerJoin(guideCaptureCheckpoints, eq(guideCaptureCheckpoints.experienceId, experiences.id))
    .where(and(eq(experiences.id, recording.id), eq(experiences.siteId, scope.siteId),
      eq(experiences.createdBy, recording.owner), eq(experiences.kind, "guide"),
      eq(guideCaptureCheckpoints.recordingPurpose, "skill_demonstration"),
      eq(guideCaptureCheckpoints.revision, recording.revision), eq(guideCaptureCheckpoints.finished, true))).limit(1);
  const [site] = await tx.select({ domain: sites.domain }).from(sites)
    .where(and(eq(sites.id, scope.siteId), eq(sites.orgId, scope.orgId))).limit(1);
  const origin = interfaceSiteOrigin(site?.domain ?? null);
  if (!source?.url || !origin || URL.parse(source.url)?.origin !== origin) return registered;
  const rows = await tx.select().from(interfacePages).where(pageScope(scope)).limit(100);
  for (const path of new Set(controls.map(control => control.page))) {
    const sample = validInterfaceSample(origin + path, origin);
    if (!sample || sample.route !== path || sample.url !== origin + path) continue;
    const overlaps = rows.filter(row => routeOverlaps(row.route, path));
    const page = overlaps.find(row => row.route === path && URL.parse(row.launchUrl)?.origin === origin);
    if (overlaps.length && (overlaps.length !== 1 || !page || !page.enabled || page.archived)) continue;
    if (!page && rows.length >= 100) continue;
    const draft = page?.draft ?? { schemaVersion: 1 as const, description: "", mode: "curated" as const,
      audience: "all" as const, liveEnabled: false, staleDays: 30, skillIds: [], elements: [] };
    const elements = [...draft.elements];
    const pending = new Map<number, string>();
    const sameLabel = (a: InterfaceElement, b: InterfaceElement) => a.label.toLowerCase() === b.label.toLowerCase() && a.role === b.role;
    const sameSelector = (a: InterfaceElement, b: InterfaceElement) => a.selectors.some(selector => b.selectors.includes(selector));
    for (const [index, control] of controls.entries()) {
      if (control.page !== path) continue;
      const { element } = control;
      if (!interfaceElement.safeParse(element).success || element.readable) continue;
      // Repeated/ambiguous identities must be reviewed in the scanner instead.
      if (controls.some((other, i) => i !== index && other.page === path &&
        (sameSelector(other.element, element) || sameLabel(other.element, element) && (!other.element.selectors.length || !element.selectors.length)))) continue;
      const activeMatches = page?.active?.elements.filter(existing => sameSelector(existing, element) || sameLabel(existing, element)) ?? [];
      if (activeMatches.length) continue;
      const matches = elements.filter(existing => sameSelector(existing, element) || sameLabel(existing, element));
      if (matches.length) {
        if (matches.length === 1 && sameLabel(matches[0], element) &&
          JSON.stringify(matches[0].selectors) === JSON.stringify(element.selectors)) pending.set(index, matches[0].id);
        continue;
      }
      if (elements.length >= MAX_ELEMENTS) continue;
      elements.push(element);
      pending.set(index, element.id);
    }
    if (elements.length !== draft.elements.length) {
      const next = interfaceDefinition.safeParse({ ...draft, elements });
      if (!next.success) continue;
      if (page) {
        const [updated] = await tx.update(interfacePages).set({ draft: next.data, version: page.version + 1, updatedAt: new Date() })
          .where(and(pageScope(scope), eq(interfacePages.id, page.id), eq(interfacePages.version, page.version))).returning();
        if (!updated) continue;
      } else {
        const [created] = await tx.insert(interfacePages).values({ id: randomUUID(), orgId: scope.orgId, siteId: scope.siteId,
          name: path, route: path, launchUrl: sample.url, draft: next.data, updatedAt: new Date() }).returning();
        rows.push(created);
      }
    }
    for (const [index, id] of pending) registered.set(index, id);
  }
  return registered;
}
