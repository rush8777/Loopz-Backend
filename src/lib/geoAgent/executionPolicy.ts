import { eq } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "../../db/client.js";
import { geoExecutionPolicies } from "../../db/schema.js";
import { env } from "../../config.js";
import type { InterfaceDefinition, InterfaceElement } from "../interfaceKnowledge/contracts.js";
import type { TrustedLabel } from "../interfaceKnowledge/trusted.js";
import { currentSemantics } from "../interfaceKnowledge/semantics.js";
import { hasRestrictedActionWording } from "../knowledge/actionSemantics.js";
import { interactionScope } from "../skills/contracts.js";
import { executionEnabled, eligibleExecutionTarget, executionProposalStatus, executionValuePolicyReady, type ExecutionScope, type ExecutionSkill } from "../skills/execution.js";

const risk = z.enum(["low", "moderate", "high", "critical", "unknown"]);
const id = z.string().min(1).max(100);
const defaults = z.object({ autoApprove: z.boolean(), navigation: z.boolean(), inputs: z.boolean() }).strict();
export const policySchema = z.object({
  enabled: z.boolean(),
  websites: z.array(defaults.extend({ siteId: id, navigationMode: z.enum(["verified", "explore", "ask"]).optional() })).max(250).optional(),
  pages: z.array(defaults.partial().extend({ siteId: id, pageId: id, access: z.enum(["read", "execute"]).optional(),
    navigationMode: z.enum(["verified", "explore", "ask"]).optional() })).max(250).optional(),
  controls: z.array(z.object({
    siteId: id, pageId: id, risk, rule: interactionScope, liveMatch: z.literal(true).optional(),
  }).strict()).max(500),
  // All matching restrictions deny; neither a control rule nor a Skill overrides one.
  denied: z.array(z.object({ siteId: id.optional(), routePrefix: z.string().max(180).regex(/^\/(?:[a-z-]+(?:\/[a-z-]+)*)?$/i).optional(),
    pageId: id.optional(), controlId: id.optional() }).strict().refine(item => !!(item.siteId || item.routePrefix || item.pageId || item.controlId))).max(100),
}).strict().superRefine((policy, ctx) => {
  const seen = new Set<string>();
  for (const scope of [...(policy.websites ?? []).map(item => item.siteId), ...(policy.pages ?? []).map(item => item.siteId + "\0" + item.pageId)]) {
    if (seen.has(scope)) ctx.addIssue({ code: "custom", message: "Duplicate permission scope" });
    seen.add(scope);
  }
  for (const entry of policy.controls) {
    const key = [entry.siteId, entry.pageId, entry.rule.targetId].join("\0");
    if (seen.has(key) || !entry.rule.interfaceRevision || !executionValuePolicyReady(entry.rule)) {
      ctx.addIssue({ code: "custom", message: "Invalid or duplicate execution control rule" });
    }
    seen.add(key);
  }
});
export type ExecutionPolicy = z.infer<typeof policySchema>;
export type PolicySnapshot = { revision: string; policy: ExecutionPolicy };
export const v2Enabled = (siteId: string) => env.GEO_EXECUTION_V2_ENABLED && executionEnabled(siteId);
export async function loadExecutionPolicy(db: DbExecutor, orgId: string, siteId: string): Promise<PolicySnapshot | undefined> {
  if (!v2Enabled(siteId)) return;
  const [row] = await db.select().from(geoExecutionPolicies).where(eq(geoExecutionPolicies.orgId, orgId)).limit(1);
  if (!row) return;
  const parsed = policySchema.safeParse(row.policy);
  // Invalid persisted policy must fail closed.
  return { revision: row.revision, policy: parsed.success ? parsed.data : { enabled: false, controls: [], denied: [] } };
}
type Page = { id: string; route: string; revision: string; definition?: InterfaceDefinition; active?: InterfaceDefinition | null };
function approvedChoices(snapshot: PolicySnapshot, siteId: string, page: Page, target: InterfaceElement) {
  const elements = (page.definition ?? page.active)?.elements;
  if (!elements || elements.filter(item => item.role === "combobox" && item.label === target.label).length !== 1) return;
  const options = elements.filter(item => item.role === "option" && item.parentLabel === target.label &&
    item.readable && currentSemantics(item)?.suggestedRisk === "low" && !deniedByPolicy(snapshot, siteId, page, item) &&
    !hasRestrictedActionWording(item.label + " " + item.description));
  if (!options.length || options.length > 12 || new Set(options.map(item => item.label.toLowerCase())).size !== options.length) return;
  return options.map(item => item.label);
}
function approvedReveal(page: Page, target: InterfaceElement) {
  const elements = (page.definition ?? page.active)?.elements;
  return target.role === "button" && !!elements &&
    elements.filter(item => item.role === "button" && item.label === target.label).length === 1 &&
    elements.some(item => item.readable && item.parentLabel === target.label && item.id !== target.id);
}
export function inheritedDefaults(snapshot: PolicySnapshot | undefined, siteId: string, pageId: string) {
  const site = snapshot?.policy.websites?.find(item => item.siteId === siteId);
  const page = snapshot?.policy.pages?.find(item => item.siteId === siteId && item.pageId === pageId);
  const autoApprove = !!site?.autoApprove && page?.autoApprove !== false;
  if (page?.access) return { autoApprove, navigation: page.access === "execute", inputs: page.access === "execute" };
  return { autoApprove,
    navigation: !!site?.navigation && page?.navigation !== false,
    inputs: !!site?.inputs && page?.inputs !== false };
}
export function exploration(snapshot: PolicySnapshot | undefined, siteId: string, page: Page, target: InterfaceElement) {
  const setting = snapshot?.policy.pages?.find(item => item.siteId === siteId && item.pageId === page.id);
  const website = snapshot?.policy.websites?.find(item => item.siteId === siteId);
  const mode = website?.navigationMode;
  const enabled = setting?.access === "execute" || !setting?.access && !!website?.navigation && setting?.navigation !== false;
  if (!snapshot || !enabled || !mode || mode === "verified" ||
    deniedByPolicy(snapshot, siteId, page, target) || !target.readable || target.role !== "link" || target.destination ||
    !target.selectors.length || !target.description.trim() || target.semantic && currentSemantics(target)?.suggestedRisk !== "low" ||
    hasRestrictedActionWording([target.label, target.parentLabel, target.description].join(" "))) return;
  // Never infer an origin-wide scope from a root route or a parameterized page.
  const scope = page.route.slice(0, page.route.lastIndexOf("/") + 1);
  if (scope === "/" || !/^\/(?:[a-z][a-z-]{0,29}\/)+$/i.test(scope)) return;
  return { mode, scope };
}
export function inheritedOperation(snapshot: PolicySnapshot, siteId: string, page: Page, target: InterfaceElement): ExecutionScope | undefined {
  const settings = inheritedDefaults(snapshot, siteId, page.id);
  const pageAccess = snapshot.policy.pages?.find(item => item.siteId === siteId && item.pageId === page.id)?.access;
  const common = { page: page.route, interfaceRevision: page.revision, targetId: target.id, allowedValues: [], reviewed: true as const };
  if (target.role === "link" && !target.destination && exploration(snapshot, siteId, page, target)) return { ...common, operation: "navigate" };
  // The explicit page default adds reversible inputs. Legacy website defaults
  // remain limited to verified links, search fields and tabs.
  let rule: ExecutionScope | undefined;
  if (pageAccess === "execute" && currentSemantics(target)?.suggestedRisk === "low" && target.readable &&
    !hasRestrictedActionWording([target.label, target.parentLabel, target.description].join(" "))) {
    if (target.role === "textbox") return { ...common, operation: "type", valuePolicy: "visitor_text", inputName: target.label };
    if (target.role === "checkbox") return { ...common, operation: "select", valuePolicy: "visitor_checkbox", inputName: target.label };
    if (approvedReveal(page, target)) return { ...common, operation: "click" };
    if (target.role === "combobox") {
      const allowedValues = approvedChoices(snapshot, siteId, page, target);
      if (allowedValues) return { ...common, operation: "select", valuePolicy: "visitor_choice", inputName: target.label, allowedValues };
    }
  }
  if (pageAccess && target.semantic?.suggestedRisk && target.semantic.suggestedRisk !== "low") return;
  if (settings.navigation && target.role === "link" && target.destination) rule = { ...common, operation: "navigate" };
  else if (settings.inputs && target.selectors.length) {
    if (target.role === "textbox" && /^(?:search|filter)(?:\s[\p{L}\p{N} ]{1,50})?$/iu.test(target.label)) {
      rule = { ...common, operation: "type", valuePolicy: "visitor_text", inputName: target.label };
    } else if (target.role === "tab") rule = { ...common, operation: "click" };
  }
  return rule && executionProposalStatus(rule, target) === "proposed" && executionValuePolicyReady(rule) ? rule : undefined;
}
const scopeMatches = (restriction: ExecutionPolicy["denied"][number], siteId: string, page: Page, target: InterfaceElement) =>
  (!restriction.siteId || restriction.siteId === siteId) &&
  (!restriction.pageId || restriction.pageId === page.id) &&
  (!restriction.controlId || restriction.controlId === target.id) &&
  (!restriction.routePrefix || restriction.routePrefix === "/" || page.route === restriction.routePrefix || page.route.startsWith(restriction.routePrefix + "/"));

export function deniedByPolicy(snapshot: PolicySnapshot | undefined, siteId: string, page: Page, target: InterfaceElement) {
  if (!snapshot) return false;
  if (!snapshot.policy.enabled || snapshot.policy.denied.some(item => scopeMatches(item, siteId, page, target))) return true;
  const entry = snapshot.policy.controls.find(item => item.siteId === siteId && item.pageId === page.id && item.rule.targetId === target.id);
  return !!entry && !["low", "moderate"].includes(entry.risk);
}
/** Temporary inputs have no durable grant. Use only the site's existing
 * search/filter permission on a Trusted Page with a documented live identity. */
export function discoveredOperation(snapshot: PolicySnapshot | undefined, siteId: string, page: Page, definition: InterfaceDefinition,
  target: InterfaceElement, proof?: TrustedLabel): ExecutionScope | undefined {
  if (!snapshot || deniedByPolicy(snapshot, siteId, page, target) || !definition.liveEnabled ||
    definition.mode !== "live" || !definition.ordinaryDiscovery || !definition.discoverEnabled ||
    !target.readable || target.role !== "textbox" || target.selectors.length || proof?.kind !== "documented" ||
    proof.label !== target.label || !proof.roles.includes("textbox") ||
    definition.elements.some(item => item.id !== target.id && item.label.toLowerCase() === target.label.toLowerCase() && item.role === target.role) ||
    !inheritedDefaults(snapshot, siteId, page.id).inputs) return;
  if (!/^(?:search|filter)(?:\s[\p{L}\p{N} ]{1,50})?$/iu.test(target.label)) return;
  return { page: page.route, interfaceRevision: page.revision, targetId: target.id, operation: "type",
    valuePolicy: "visitor_text", inputName: target.label, allowedValues: [], reviewed: true };
}
export const policyReference = (snapshot: PolicySnapshot): ExecutionSkill => ({ id: "organization-policy", revision: snapshot.revision, policy: true });
export function policyCurrent(snapshot: PolicySnapshot | undefined, reference: ExecutionSkill) {
  return !!snapshot?.policy.enabled && reference.policy === true && reference.id === "organization-policy" && reference.revision === snapshot.revision;
}

/** Permission is reviewed by an administrator independently of Skills. High /
 * critical / unknown mutations cannot be verified by V1's local DOM outcomes
 * and are deliberately not executable. A navigation requires a registered link,
 * while input and reversible UI controls require explicit revision-bound rules. */
export function policyOperation(snapshot: PolicySnapshot | undefined, siteId: string, page: Page, target: InterfaceElement): ExecutionScope | undefined {
  if (!snapshot?.policy.enabled || deniedByPolicy(snapshot, siteId, page, target)) return;
  const entry = snapshot.policy.controls.find(item => item.siteId === siteId && item.pageId === page.id && item.rule.targetId === target.id);
  if (!entry) return inheritedOperation(snapshot, siteId, page, target);
  if (entry.rule.page !== page.route || entry.rule.interfaceRevision !== page.revision || !["low", "moderate"].includes(entry.risk)) return;
  // No free-form model classification, no semantic overrides from documentation.
  const rule = { ...entry.rule, reviewed: true as const };
  if (!executionValuePolicyReady(rule)) return;
  if (entry.liveMatch) {
    // Only an explicitly approved, published input can use the bounded live
    // resolver. Never promote an arbitrary discovery or a button to execution.
    if (!target.readable || target.selectors.length && !["combobox", "button"].includes(target.role) || !target.label.trim() ||
      currentSemantics(target)?.suggestedRisk !== "low" ||
      hasRestrictedActionWording([target.label, target.parentLabel, target.description].join(" "))) return;
    if (target.role === "checkbox" && rule.valuePolicy === "visitor_checkbox" ||
      target.role === "textbox" && rule.valuePolicy === "visitor_text") return rule;
    if (target.role === "combobox" && rule.valuePolicy === "visitor_choice" &&
      JSON.stringify(approvedChoices(snapshot, siteId, page, target)) === JSON.stringify(rule.allowedValues)) return rule;
    if (rule.operation === "click" && approvedReveal(page, target)) return rule;
    return;
  }
  if (!eligibleExecutionTarget(rule, target)) return;
  return rule;
}

export function policyAllowsRule(snapshot: PolicySnapshot | undefined, siteId: string, page: Page, target: InterfaceElement, rule: ExecutionScope) {
  if (deniedByPolicy(snapshot, siteId, page, target)) return false;
  const entry = snapshot?.policy.controls.find(item => item.siteId === siteId && item.pageId === page.id && item.rule.targetId === target.id);
  if (!entry) return true;
  const current = policyOperation(snapshot, siteId, page, target);
  return !!current && current.operation === rule.operation && current.valuePolicy === rule.valuePolicy &&
    JSON.stringify(current.allowedValues) === JSON.stringify(rule.allowedValues);
}
