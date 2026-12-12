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
