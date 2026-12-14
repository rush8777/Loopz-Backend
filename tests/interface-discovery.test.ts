import { describe, expect, it } from "vitest";
import { discoveredControl, type InterfaceDefinition } from "../src/lib/interfaceKnowledge/contracts.js";
import { currentDiscovered, readPolicy } from "../src/lib/interfaceKnowledge/screen.js";
import { restrictActive } from "../src/lib/interfaceKnowledge/registry.js";

const control = { id: "00000000-0000-4000-8000-000000000001", role: "button" as const, category: "Controls" as const,
  label: "Export report", description: "", readable: true, selectors: ['[data-movcues-target="export-report"]'] };
const definition: InterfaceDefinition = { schemaVersion: 1, description: "", mode: "live", liveEnabled: true, discoverEnabled: true,
  audience: "all", staleDays: 30, skillIds: [], elements: [] };
const page = { id: "page", revision: "revision", route: "/reports", active: definition };

describe("temporary interface discovery authorization", () => {
  it("requires a marked static locator and a safe semantic label", () => {
    const base = { label: "Export report", role: "button", selector: control.selectors[0] };
    expect(discoveredControl.safeParse(base).success).toBe(true);
    for (const invalid of [{ ...base, selector: '[data-testid="export-report"]' },
      { ...base, label: "Password" }, { ...base, role: "password" }, { ...base, label: "jane@example.com" }]) {
      expect(discoveredControl.safeParse(invalid).success).toBe(false);
    }
  });
  it("binds discovery to the approved live page revision and bounded consent lease", () => {
    const expiry = Date.now() + 60_000;
    const access = { pageId: page.id, revision: page.revision, expiresAt: expiry, consent: "consent",
      discovery: { pageId: page.id, revision: page.revision, expiresAt: expiry, elements: [control] } };
    expect(readPolicy(page, "ticket").discovery).toBe(true);
    expect(currentDiscovered(access, page)).toEqual([control]);
    expect(currentDiscovered(null, page)).toEqual([]);
    expect(currentDiscovered(access, { ...page, revision: "new" })).toEqual([]);
    expect(currentDiscovered(access, { ...page, id: "another" })).toEqual([]);
    expect(currentDiscovered({ ...access, expiresAt: Date.now() - 1 }, page)).toEqual([]);
    const revoked = restrictActive(definition, { ...definition, mode: "curated" })!;
    expect(readPolicy({ ...page, active: revoked }, "ticket").discovery).toBeUndefined();
    expect(currentDiscovered(access, { ...page, active: revoked })).toEqual([]);
  });
});


const semantic = (quote: string, label: string, overrides: Partial<import("../src/lib/knowledge/actionSemantics.js").SemanticAction> = {}) => ({
  quote, operation: "download report", entity: "report", names: [{ label, kind: "alias" as const }], roles: ["button" as const],
  status: "unconditional" as const, risk: "low" as const, preconditions: "", outcome: "", reveals: [], ...overrides,
});
const match = (chunkId: string, content: string, actions: ReturnType<typeof semantic>[]) => ({ chunkId, content, actionSemantics: { version: 1 as const, actions } });

it("requires explicit ordinary discovery opt-in with source-linked LLM aliases, not action verbs", async () => {
  const { trustedCandidates, groundedFor } = await import("../src/lib/interfaceKnowledge/trusted.js");
  const quote = "Report data is available as a downloadable file.";
  const labels = trustedCandidates([match("doc", quote, [semantic(quote, "Export report")])], "Get a copy of my analytics");
  expect(labels.map(item => item.label)).toEqual(["Export report"]);
  expect(groundedFor(labels[0], "Get a copy of my analytics", "Export report", "button")).toBeDefined();
  expect(groundedFor(labels[0], "Invite colleague", "Export report", "button")).toBeUndefined();
  expect(groundedFor(labels[0], "Get a copy of my analytics", "Export report", "option")).toBeUndefined();
  expect(readPolicy(page, "ticket", labels)).not.toHaveProperty("ordinaryLabels");
  const active = { ...definition, ordinaryDiscovery: true };
  expect(readPolicy({ ...page, active }, "ticket", labels).ordinaryLabels).toEqual(["Export report"]);
  expect(restrictActive(active, { ...definition, ordinaryDiscovery: false })?.ordinaryDiscovery).toBe(false);
});

it("abstains from conditional, prohibited, ambiguous, fabricated and consequential semantics", async () => {
  const { trustedCandidates } = await import("../src/lib/interfaceKnowledge/trusted.js");
  const quote = "Report data is available as a downloadable file.";
  const base = match("doc", quote, [semantic(quote, "Export report")]);
  const prohibited = "The report export is no longer available.";
  const conditional = "A report export is available with administrator approval.";
  const conflict = match("other", prohibited, [semantic(prohibited, "Export report", { status: "prohibited" })]);
  expect(trustedCandidates([base, conflict], "Export report")).toEqual([]);
  expect(trustedCandidates([match("conditional", conditional, [semantic(conditional, "Export report", { status: "conditional", preconditions: "administrator approval" })])], "Export report")).toEqual([]);
  expect(trustedCandidates([match("other", quote, [semantic("Fabricated source quote.", "Export report")])], "Export report")).toEqual([]);
  expect(trustedCandidates([match("other", quote, [semantic(quote, "Delete account", { risk: "consequential" })])], "Delete account")).toEqual([]);
  expect(trustedCandidates([base, match("other", quote, [semantic(quote, "Export report", { entity: "customer records" })])], "Export report")).toEqual([]);
  expect(trustedCandidates([{ ...base, actionSemantics: null }], "Export report")).toEqual([]);
  const negated = "Never click Export report.";
  expect(trustedCandidates([match("negated", negated, [semantic("click Export report.", "Export report")])], "Export report")).toEqual([]);
});

it("preserves multilingual names and verifies explicit source reveal edges, not label similarity", async () => {
  const { trustedCandidates, verifiedReveal } = await import("../src/lib/interfaceKnowledge/trusted.js");
  const quote = "Al abrir el selector aparecen las opciones de tarea finalizada.";
  const actions = [
    semantic(quote, "Seleccionar activador", { operation: "open trigger selector", entity: "trigger", roles: ["combobox"], reveals: [1] }),
    semantic(quote, "Tarea completada", { operation: "select completion trigger", entity: "trigger", roles: ["option"] }),
    semantic(quote, "Tarea creada", { operation: "select creation trigger", entity: "trigger", roles: ["option"] }),
  ];
  const [parent, correct, wrong] = trustedCandidates([match("doc", quote, actions)], "Cuando termina una tarea");
  expect(verifiedReveal(parent, correct, "option")).toBe(true);
  expect(verifiedReveal(parent, wrong, "option")).toBe(false);
  expect(verifiedReveal(parent, correct, "button")).toBe(false);
  expect(verifiedReveal(parent, { ...correct, chunk: "other" }, "option")).toBe(false);
});
