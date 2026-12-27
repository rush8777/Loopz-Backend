import { eq } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "../../db/client.js";
import { geoExecutionPolicies } from "../../db/schema.js";
import { env } from "../../config.js";
import type { InterfaceElement } from "../interfaceKnowledge/contracts.js";
import { interactionScope } from "../skills/contracts.js";
import { executionEnabled, executionProposalStatus, executionValuePolicyReady, type ExecutionScope, type ExecutionSkill } from "../skills/execution.js";

const risk = z.enum(["low", "moderate", "high", "critical", "unknown"]);
const id = z.string().min(1).max(100);
export const policySchema = z.object({
  enabled: z.boolean(),
  controls: z.array(z.object({
    siteId: id, pageId: id, risk, rule: interactionScope,
  }).strict()).max(500),
  // All matching restrictions deny; neither a control rule nor a Skill overrides one.
  denied: z.array(z.object({ siteId: id.optional(), routePrefix: z.string().max(180).regex(/^\/(?:[a-z-]+(?:\/[a-z-]+)*)?$/i).optional(),
    pageId: id.optional(), controlId: id.optional() }).strict().refine(item => !!(item.siteId || item.routePrefix || item.pageId || item.controlId))).max(100),
}).strict().superRefine((policy, ctx) => {
  const seen = new Set<string>();
  for (const entry of policy.controls) {
    const key = [entry.siteId, entry.pageId, entry.rule.targetId].join("\0");
    if (seen.has(key) || !entry.rule.interfaceRevision || entry.rule.semanticReview || !executionValuePolicyReady(entry.rule)) {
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
  if (!entry || entry.rule.page !== page.route || entry.rule.interfaceRevision !== page.revision || !["low", "moderate"].includes(entry.risk)) return;
  // No free-form model classification, no semantic overrides from documentation.
  const rule = { ...entry.rule, reviewed: true as const };
  if (!executionValuePolicyReady(rule) || executionProposalStatus(rule, target) !== "proposed") return;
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
