import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { autoApproveScan, rescan, type InterfacePage } from "../src/lib/interfaceKnowledge/registry.js";
import { descriptionBasis } from "../src/lib/interfaceKnowledge/semantics.js";
import type { InterfaceDefinition } from "../src/lib/interfaceKnowledge/contracts.js";
const definition: InterfaceDefinition = { schemaVersion: 1, description: "", mode: "curated", liveEnabled: false, audience: "all", staleDays: 30, skillIds: [], elements: [] };
const scan = { label: "Reports", role: "link" as const, category: "Navigation" as const, description: "Link labeled Reports.", selectors: ['[data-testid="reports"]'], destination: "/reports" };
function enriched(draft: InterfaceDefinition) {
  return { ...draft, elements: draft.elements.map(element => {
    const next = { ...element, description: element.label + " opens a page." };
    return { ...next, semantic: { basis: descriptionBasis(next), goals: ["View reports"], evidence: { kind: "inferred" as const, id: next.id } } };
  }) };
}
const empty = { id: randomUUID(), draft: definition, active: null } as InterfacePage;
describe("automatic scanner approval", () => {
  it("publishes only new safe uniquely located controls and keeps existing exclusions", () => {
    const now = new Date();
    const observed = rescan(empty, { version: 1, elements: [scan, { ...scan, label: "Delete", selectors: ['[data-testid="delete"]'] }, { ...scan, label: "Unresolved", selectors: [] }] }, now);
    const approved = autoApproveScan({ ...empty, draft: enriched(observed.draft) }, enriched(observed.draft), observed.matched, true, new Set(observed.matched.map(m => m.id)));
    expect(approved.active!.elements.map(e => e.label)).toEqual(["Reports"]);
    expect(approved.draft.liveEnabled).toBe(true);
    expect(approved.active!.elements[0].semantic?.evidence.kind).toBe("inferred");
    const existing = { ...empty, ...approved };
    const next = rescan(existing, { version: 2, elements: [{ ...scan, label: "Changed reports" }] }, now);
    const updated = autoApproveScan(existing, next.draft, next.matched, true);
    expect(updated.active!.elements[0].readable).toBe(false);
    expect(updated.draft.elements.every(e => !e.readable)).toBe(true);
  });
  it("keeps unenriched and previously excluded controls in draft", () => {
    const observed = rescan(empty, { version: 1, elements: [scan] }, new Date());
    const ids = new Set(observed.matched.map(m => m.id));
    expect(autoApproveScan(empty, observed.draft, observed.matched, true, ids).active).toBeNull();
    const draft = enriched(observed.draft);
    expect(autoApproveScan({ ...empty, draft }, draft, observed.matched, true).active).toBeNull();
  });
  it("withdraws missing controls only for full scans", () => {
    const observed = rescan(empty, { version: 1, elements: [scan] }, new Date());
    const approved = autoApproveScan({ ...empty, draft: enriched(observed.draft) }, enriched(observed.draft), observed.matched, true, new Set(observed.matched.map(m => m.id)));
    const existing = { ...empty, ...approved };
    expect(autoApproveScan(existing, approved.draft, [], false).active!.elements[0].readable).toBe(true);
    expect(autoApproveScan(existing, approved.draft, [], true).active!.elements[0].readable).toBe(false);
  });
});
