import { describe, expect, it } from "vitest";
import { discoveredOperation, deniedByPolicy, policyAllowsRule, policyCurrent, policyOperation, policyReference, policySchema, type PolicySnapshot } from "../src/lib/geoAgent/executionPolicy.js";
import { descriptionBasis } from "../src/lib/interfaceKnowledge/semantics.js";
import type { InterfaceElement } from "../src/lib/interfaceKnowledge/contracts.js";

const page = { id: "page", route: "/procurement", revision: "rev" };
const target = { id: "control", label: "Supplier search", role: "textbox", description: "Filters the visible suppliers.", readable: true, selectors: ["#supplier"] } as InterfaceElement;
const snapshot: PolicySnapshot = { revision: "policy-rev", policy: { enabled: true, denied: [], controls: [{
  siteId: "site", pageId: page.id, risk: "low",
  rule: { page: page.route, interfaceRevision: page.revision, targetId: target.id, operation: "type", valuePolicy: "visitor_text", inputName: target.label, allowedValues: [] },
}] } };
describe("independent execution policy", () => {
  it("only offers unregistered navigation for approved links within an explicit page setting", () => {
    const source = { ...page, route: "/reports/overview" };
    const link: InterfaceElement = { ...target, label: "View history", description: "Opens the report history.",
      role: "link", selectors: ['[data-testid="history"]'] };
    const settings: PolicySnapshot = { ...snapshot, policy: { enabled: true, denied: [], controls: [],
      websites: [{ siteId: "site", navigation: true, inputs: false, autoApprove: false, navigationMode: "explore" }],
      pages: [{ siteId: "site", pageId: page.id, access: "execute" }] } };
    expect(policyOperation(settings, "site", source, link)?.operation).toBe("navigate");
    expect(policyOperation(settings, "site", page, link)).toBeUndefined();
    expect(policyOperation(settings, "site", source, { ...link, role: "button" })).toBeUndefined();
    expect(policyOperation(settings, "site", source, { ...link, readable: false })).toBeUndefined();
    expect(policyOperation(settings, "site", source, { ...link, label: "Delete report" })).toBeUndefined();
    expect(policyOperation(settings, "site", source, { ...link, selectors: [] })).toBeUndefined();
    settings.policy.websites![0].navigationMode = "verified";
    expect(policyOperation(settings, "site", source, link)).toBeUndefined();
  });
  it("requires a readable dependent control before allowing a disclosure", () => {
    const button: InterfaceElement = { ...target, label: "Filters", role: "button", selectors: [] };
    button.semantic = { basis: descriptionBasis(button), goals: [], suggestedRisk: "low", evidence: { kind: "documentation", id: "doc" } };
    const active = { schemaVersion: 1 as const, description: "", mode: "curated" as const, audience: "all" as const,
      liveEnabled: true, staleDays: 30, skillIds: [], elements: [button] };
    const defaults: PolicySnapshot = { ...snapshot, policy: { enabled: true, controls: [], denied: [],
      pages: [{ siteId: "site", pageId: page.id, access: "execute" }] } };
    expect(policyOperation(defaults, "site", { ...page, active }, button)).toBeUndefined();
    active.elements.push({ ...target, id: "child", parentLabel: button.label });
    expect(policyOperation(defaults, "site", { ...page, active }, button)?.operation).toBe("click");
  });
  it("derives dropdown choices from approved low-risk children only", () => {
    const low = (element: InterfaceElement): InterfaceElement => ({ ...element, semantic: {
      basis: descriptionBasis(element), goals: [], suggestedRisk: "low", evidence: { kind: "documentation", id: "doc" },
    } });
    const select = low({ ...target, label: "Country", role: "combobox", selectors: [] });
    const option = low({ ...target, id: "option", role: "option", label: "Canada", parentLabel: "Country", selectors: [] });
    const active = { schemaVersion: 1 as const, description: "", mode: "curated" as const, audience: "all" as const,
      liveEnabled: true, staleDays: 30, skillIds: [], elements: [select, option, { ...option, id: "hidden", readable: false }] };
    const defaults: PolicySnapshot = { ...snapshot, policy: { enabled: true, controls: [], denied: [],
      pages: [{ siteId: "site", pageId: page.id, access: "execute" }] } };
    expect(policyOperation(defaults, "site", { ...page, active }, select)?.allowedValues).toEqual(["Canada"]);
    active.elements.push({ ...option, id: "duplicate" });
    expect(policyOperation(defaults, "site", { ...page, active }, select)).toBeUndefined();
  });
  it("applies the page default only to eligible controls and honors explicit overrides", () => {
    const field = { ...target, label: "Table name", selectors: [] };
    const approved: InterfaceElement = { ...field, semantic: { basis: descriptionBasis(field), goals: [],
      evidence: { kind: "documentation", id: "doc" }, suggestedRisk: "low" } };
    const defaults: PolicySnapshot = { ...snapshot, policy: { enabled: true, denied: [], controls: [],
      pages: [{ siteId: "site", pageId: page.id, access: "execute" }] } };
    expect(policySchema.safeParse(defaults.policy).success).toBe(true);
    expect(policyOperation(defaults, "site", page, approved)?.operation).toBe("type");
    expect(policyOperation(defaults, "site", page, { ...approved, readable: false })).toBeUndefined();
    expect(policyOperation(defaults, "site", page, { ...approved, role: "button" })).toBeUndefined();
    expect(policyOperation(defaults, "site", page, { ...approved, semantic: { ...approved.semantic!, suggestedRisk: "high" } })).toBeUndefined();
    expect(policyOperation(defaults, "other", page, approved)).toBeUndefined();
    const read = { ...defaults, policy: { ...defaults.policy, pages: [{ siteId: "site", pageId: page.id, access: "read" as const }] } };
    expect(policyOperation(read, "site", page, approved)).toBeUndefined();
    expect(policyOperation({ ...read, policy: { ...read.policy, controls: snapshot.policy.controls } }, "site", page, target)?.operation).toBe("type");
    const denied = { ...defaults, policy: { ...defaults.policy, denied: [{ siteId: "site", pageId: page.id, controlId: field.id }] } };
    expect(policyOperation(denied, "site", page, approved)).toBeUndefined();
  });
  it("limits temporary execution to documented search inputs on opted-in Trusted Pages", () => {
    const live = { ...snapshot, policy: { ...snapshot.policy, controls: [],
      websites: [{ siteId: "site", inputs: true, autoApprove: false, navigation: false }] } };
    const field = { ...target, label: "Search suppliers", selectors: [] };
    const definition = { schemaVersion: 1 as const, description: "", mode: "live" as const, audience: "all" as const,
      liveEnabled: true, discoverEnabled: true, ordinaryDiscovery: true, staleDays: 30, skillIds: [], elements: [field] };
    const proof = { label: field.label, kind: "documented" as const, chunk: "doc", instruction: "Search suppliers",
      operation: "filter", entity: "suppliers", roles: ["textbox" as const], action: 0, objective: "request", reveals: [] };
    expect(discoveredOperation(live, "site", page, definition, field, proof)?.operation).toBe("type");
    expect(discoveredOperation(live, "site", page, definition, field)).toBeUndefined();
    expect(discoveredOperation(live, "site", page, definition, field, { ...proof, kind: "alias" })).toBeUndefined();
    expect(discoveredOperation(live, "site", page, { ...definition, ordinaryDiscovery: false }, field, proof)).toBeUndefined();
    expect(discoveredOperation(live, "site", page, { ...definition, elements: [{ ...field, id: "excluded", readable: false }] }, field, proof)).toBeUndefined();
    const blocked = { ...live, policy: { ...live.policy, denied: [{ siteId: "site", pageId: page.id }] } };
    expect(discoveredOperation(blocked, "site", page, definition, field, proof)).toBeUndefined();
  });
  it("allows live matching only on an explicitly approved, current low-risk input", () => {
    const field = { ...target, selectors: [] };
    const approved: InterfaceElement = { ...field, semantic: { basis: descriptionBasis(field), goals: [],
      evidence: { kind: "documentation", id: "doc" }, suggestedRisk: "low" } };
    const live: PolicySnapshot = { ...snapshot, policy: { ...snapshot.policy,
      controls: [{ ...snapshot.policy.controls[0], liveMatch: true }] } };
    expect(policyOperation(snapshot, "site", page, approved)).toBeUndefined();
    expect(policyOperation(live, "site", page, approved)?.operation).toBe("type");
    expect(policyOperation(live, "site", page, { ...approved, description: "Changes the account" })).toBeUndefined();
    expect(policyOperation(live, "site", page, { ...approved, role: "button" })).toBeUndefined();
    expect(policyOperation(live, "site", { ...page, revision: "old" }, approved)).toBeUndefined();
  });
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

describe("inherited website defaults", () => {
  const inherited: PolicySnapshot = { revision: "policy", policy: {
    enabled: true, controls: [], denied: [], websites: [{ siteId: "site", autoApprove: true, navigation: true, inputs: true }],
  } };
  const link = { ...target, role: "link", label: "Reports", description: "Reports", destination: "/reports" } as InterfaceElement;
  it("uses no individual grants at scale and respects scope and explicit exclusions", () => {
    const start = performance.now();
    let accepted = 0;
    for (let p = 0; p < 20; p++) for (let e = 0; e < 50; e++) {
      const current = { ...page, id: "page-" + p };
      const control = { ...link, id: "control-" + e };
      if (policyOperation(inherited, "site", current, control)) accepted++;
      expect(policyOperation(inherited, "other", current, control)).toBeUndefined();
    }
    console.log("1000 inherited decisions with tenant negatives (ms)", (performance.now() - start).toFixed(2));
    expect(accepted).toBe(1000);
    expect(policyOperation({ ...inherited, policy: { ...inherited.policy, pages: [{ siteId: "site", pageId: page.id, navigation: false }] } }, "site", page, link)).toBeUndefined();
    expect(policyOperation({ ...inherited, policy: { ...inherited.policy, denied: [{ siteId: "site", pageId: page.id, controlId: link.id }] } }, "site", page, link)).toBeUndefined();
  });
  it("only permits narrowly supported local interactions", () => {
    const marked = { ...target, label: "Search suppliers", selectors: ['[data-movcues-target="search"]'] };
    expect(policyOperation(inherited, "site", page, marked)).toMatchObject({ operation: "type", valuePolicy: "visitor_text" });
    expect(policyOperation(inherited, "site", page, { ...marked, selectors: ['[name="search"]'] })).toMatchObject({ operation: "type" });
    expect(policyOperation(inherited, "site", page, { ...marked, selectors: [] })).toBeUndefined();
    expect(policyOperation(inherited, "site", page, { ...marked, label: "Delete supplier", role: "button" })).toBeUndefined();
    expect(policyOperation(inherited, "site", page, { ...marked, readable: false })).toBeUndefined();
    expect(policyOperation(inherited, "site", page, { ...marked, label: "Unknown action", role: "button" })).toBeUndefined();
  });
});
