import { describe, expect, it } from "vitest";
import { deniedByPolicy, policyAllowsRule, policyCurrent, policyOperation, policyReference, policySchema, type PolicySnapshot } from "../src/lib/geoAgent/executionPolicy.js";
import { descriptionBasis } from "../src/lib/interfaceKnowledge/semantics.js";
import type { InterfaceElement } from "../src/lib/interfaceKnowledge/contracts.js";

const page = { id: "page", route: "/procurement", revision: "rev" };
const target = { id: "control", label: "Supplier search", role: "textbox", description: "Filters the visible suppliers.", readable: true, selectors: ["#supplier"] } as InterfaceElement;
const snapshot: PolicySnapshot = { revision: "policy-rev", policy: { enabled: true, denied: [], controls: [{
  siteId: "site", pageId: page.id, risk: "low",
  rule: { page: page.route, interfaceRevision: page.revision, targetId: target.id, operation: "type", valuePolicy: "visitor_text", inputName: target.label, allowedValues: [] },
}] } };
describe("independent execution policy", () => {
  it("permits an explicitly reviewed low-risk control without a Skill", () => {
    expect(policySchema.safeParse(snapshot.policy).success).toBe(true);
    expect(policyOperation(snapshot, "site", page, target)).toMatchObject({ operation: "type", reviewed: true });
    expect(policyCurrent(snapshot, policyReference(snapshot))).toBe(true);
  });
  it("fails closed across site, target, policy and interface revisions", () => {
    expect(policyOperation(snapshot, "another-site", page, target)).toBeUndefined();
    expect(policyOperation(snapshot, "site", { ...page, revision: "new" }, target)).toBeUndefined();
    expect(policyOperation(snapshot, "site", page, { ...target, readable: false })).toBeUndefined();
    expect(policyOperation(snapshot, "site", page, { ...target, id: "fabricated" })).toBeUndefined();
    expect(policyCurrent({ ...snapshot, revision: "new" }, policyReference(snapshot))).toBe(false);
  });
  it("blocks denied scopes, high, critical and unknown actions and restricted control wording", () => {
    for (const risk of ["high", "critical", "unknown"] as const) {
      const changed = { ...snapshot, policy: { ...snapshot.policy, controls: [{ ...snapshot.policy.controls[0], risk }] } };
      expect(deniedByPolicy(changed, "site", page, target)).toBe(true);
      expect(policyOperation(changed, "site", page, target)).toBeUndefined();
    }
    const blocked = { ...snapshot, policy: { ...snapshot.policy, denied: [{ routePrefix: "/procurement" }] } };
    expect(policyOperation(blocked, "site", page, target)).toBeUndefined();
    expect(policyOperation(snapshot, "site", page, { ...target, label: "Delete supplier" })).toBeUndefined();
    expect(policyAllowsRule(snapshot, "site", page, target, { ...snapshot.policy.controls[0].rule, valuePolicy: "visitor_number" })).toBe(false);
  });
  it("requires current semantic proof for reviewed wording and never authorizes submission", () => {
    const navigation = { ...target, role: "link" as const, label: "New purchase order", destination: "/builder",
      description: "Opens an empty form for review." };
    const entry = snapshot.policy.controls[0];
    const rule = { page: page.route, interfaceRevision: page.revision, targetId: target.id, operation: "navigate" as const, allowedValues: [] };
    const policy = { ...snapshot, policy: { ...snapshot.policy, controls: [{ ...entry, rule }] } };
    expect(policyOperation(policy, "site", page, navigation)).toBeUndefined();
    const reviewed = { ...policy, policy: { ...policy.policy, controls: [{ ...entry, rule: { ...rule,
      semanticReview: { basis: descriptionBasis(navigation), quote: navigation.description } } }] } };
    expect(policyOperation(reviewed, "site", page, navigation)?.operation).toBe("navigate");
    expect(policyOperation(reviewed, "site", page, { ...navigation, description: "Submits the order." })).toBeUndefined();
    const submit = { ...navigation, label: "Submit purchase order" };
    reviewed.policy.controls[0].rule.semanticReview.basis = descriptionBasis(submit);
    expect(policyOperation(reviewed, "site", page, submit)).toBeUndefined();
  });
  it("rejects duplicate rules and missing revision bindings", () => {
    expect(policySchema.safeParse({ ...snapshot.policy, controls: [...snapshot.policy.controls, ...snapshot.policy.controls] }).success).toBe(false);
    expect(policySchema.safeParse({ ...snapshot.policy, controls: [{ ...snapshot.policy.controls[0], rule: { ...snapshot.policy.controls[0].rule, interfaceRevision: undefined } }] }).success).toBe(false);
  });
});
