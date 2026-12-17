import { and, eq } from "drizzle-orm";
import { env } from "../../config.js";
import type { DbExecutor } from "../../db/client.js";
import { agentSkills, interfacePages } from "../../db/schema.js";
import type { InterfaceElement } from "../interfaceKnowledge/contracts.js";
import { currentInterfacePage, pageScope, pageStatus } from "../interfaceKnowledge/registry.js";
import type { KnowledgeScope } from "../knowledge/retrieval.js";
import { hasRestrictedActionWording } from "../knowledge/actionSemantics.js";
import type { NaturalLanguageSkill } from "./contracts.js";

export type ExecutionSkill = { id: string; revision: string };
export type ExecutionScope = NaturalLanguageSkill["scope"][number];
export const executionEnabled = (siteId: string) => env.GEO_EXECUTION_ENABLED && env.GEO_EXECUTION_SITE_IDS.includes(siteId);

export function eligibleExecutionTarget(rule: ExecutionScope, target: InterfaceElement) {
  if (!rule.reviewed || !target.readable || !target.selectors.length) return false;
  if (hasRestrictedActionWording([target.label, target.description, target.semantic?.basis].join(" "))) return false;
  if (rule.operation === "navigate") return target.role === "link" && !!target.destination;
  if (rule.operation === "type") return target.role === "textbox";
  if (rule.operation === "select") return ["combobox", "option", "radio", "checkbox"].includes(target.role);
  return ["button", "tab", "menuitem", "combobox"].includes(target.role);
}

export async function reviewExecutionScope(db: DbExecutor, scope: KnowledgeScope, draft: NaturalLanguageSkill) {
  if (!executionEnabled(scope.siteId) || !draft.scope.length || draft.metadata.preconditions.length || draft.requiredInputs.length) return;
  const seen = new Set<string>();
  const approved: ExecutionScope[] = [];
  for (const rule of draft.scope) {
    const key = rule.page + "\0" + rule.targetId;
    if (seen.has(key) || (rule.operation === "type" || rule.operation === "select") && rule.allowedValues.length !== 1) return;
    seen.add(key);
    const [row] = await db.select({ launchUrl: interfacePages.launchUrl }).from(interfacePages)
      .where(and(pageScope(scope), eq(interfacePages.route, rule.page))).limit(1);
    if (!row) return;
    const url = new URL(rule.page, row.launchUrl);
    const page = await currentInterfacePage(db, scope, url, true);
    const target = page?.active.elements.find(item => item.id === rule.targetId);
    if (!page?.active.liveEnabled || pageStatus(page) !== "ready" || !target || !eligibleExecutionTarget(rule, target)) return;
    if (rule.operation === "navigate" && (!target.destination ||
      !(await currentInterfacePage(db, scope, new URL(target.destination, url), true))?.active.liveEnabled)) return;
    approved.push({ ...rule, interfaceRevision: page.revision });
  }
  return { ...draft, scope: approved };
}

export async function currentExecutionSkill(db: DbExecutor, scope: KnowledgeScope, selected: string[] | undefined, skill: ExecutionSkill) {
  if (!executionEnabled(scope.siteId) || !selected?.includes(skill.id)) return;
  const [row] = await db.select({ workflow: agentSkills.workflow }).from(agentSkills)
    .where(and(eq(agentSkills.orgId, scope.orgId), eq(agentSkills.siteId, scope.siteId), eq(agentSkills.id, skill.id),
      eq(agentSkills.revision, skill.revision), eq(agentSkills.enabled, true), eq(agentSkills.indexState, "ready"))).limit(1);
  return row?.workflow?.mode === "execute" ? row.workflow : undefined;
}

export function operationFor(workflow: NaturalLanguageSkill, page: { route: string; revision: string }, target: InterfaceElement) {
  const rule = workflow.scope.find(rule => rule.page === page.route && rule.targetId === target.id && rule.interfaceRevision === page.revision);
  return rule && eligibleExecutionTarget(rule, target) ? rule : undefined;
}
