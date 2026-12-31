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
  websites: z.array(defaults.extend({ siteId: id })).max(250).optional(),
  pages: z.array(defaults.partial().extend({ siteId: id, pageId: id })).max(250).optional(),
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
type Page = { id: string; route: string; revision: string };
export function inheritedDefaults(snapshot: PolicySnapshot | undefined, siteId: string, pageId: string) {
  const site = snapshot?.policy.websites?.find(item => item.siteId === siteId);
  const page = snapshot?.policy.pages?.find(item => item.siteId === siteId && item.pageId === pageId);
  return { autoApprove: !!site?.autoApprove && page?.autoApprove !== false,
    navigation: !!site?.navigation && page?.navigation !== false,
    inputs: !!site?.inputs && page?.inputs !== false };
}
export function inheritedOperation(snapshot: PolicySnapshot, siteId: string, page: Page, target: InterfaceElement): ExecutionScope | undefined {
  const settings = inheritedDefaults(snapshot, siteId, page.id);
  const common = { page: page.route, interfaceRevision: page.revision, targetId: target.id, allowedValues: [], reviewed: true as const };
  // A registered route is still checked by the planner and dispatch. Only uniquely
  // located search fields and tabs receive local interaction defaults; labels alone
  // cannot authorize arbitrary buttons, selects or mutations.
  let rule: ExecutionScope | undefined;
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
    if (!target.readable || target.selectors.length || !target.label.trim() ||
      currentSemantics(target)?.suggestedRisk !== "low" ||
      hasRestrictedActionWording([target.label, target.parentLabel, target.description].join(" "))) return;
    if (target.role === "checkbox" && rule.valuePolicy === "visitor_checkbox" ||
      target.role === "textbox" && rule.valuePolicy === "visitor_text") return rule;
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
