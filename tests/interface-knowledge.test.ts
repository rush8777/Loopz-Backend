import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createTestApp, signup } from "./helpers.js";
import { matchInterfaceRoute, observationInput } from "../src/lib/interfaceKnowledge/contracts.js";
import { currentInterfacePage } from "../src/lib/interfaceKnowledge/registry.js";
import { interfaceEvidence } from "../src/lib/interfaceKnowledge/reasoning.js";
import { supportsClaim } from "../src/lib/geoAgent/evidence.js";

const origin = "https://example.test";
const button = { role: "button", category: "Controls", label: "Create project", description: "Opens the project creation form.", selectors: [] };

async function setup() {
  const generate = vi.fn(async () => ({ text: JSON.stringify({ suggestions: [] }), provider: "mock" as const, model: "fixture",
    usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } }));
  const ctx = await createTestApp({ aiProvider: { name: "mock", model: "fixture", generate }, knowledgeEmbedder: null });
  const owner = await signup(ctx.app);
  const headers = { authorization: `Bearer ${owner.accessToken}` };
  const site = (await ctx.app.inject({ url: "/auth/onboarding", headers })).json().site;
  const base = `/orgs/${owner.org.id}/sites/${site.id}/knowledge/interface/pages`;
  return { ...ctx, owner, site, headers, base, generate, scope: { orgId: owner.org.id, siteId: site.id } };
}

describe("approved interface registry", () => {
  it("scopes scanner exchange, curates a draft and atomically withdraws approval", async () => {
    const ctx = await setup();
    try {
      const create = { name: "Project workspace", url: origin + "/projects/example", route: "/projects/:projectId" };
      const created = await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers, payload: create });
      expect(created.statusCode, created.body).toBe(201);
      const page = created.json().page;
      expect(page.status).toBe("draft");
      expect(page.liveEnabled).toBe(false);
      expect((await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers, payload: { ...create, route: "/projects/example" } })).statusCode).toBe(409);
      expect((await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers, payload: { ...create, url: origin + "/projects/example?token=private" } })).statusCode).toBe(400);
      const url = `${ctx.base}/${page.id}`;
      const scan = await ctx.app.inject({ method: "POST", url: url + "/scan", headers: ctx.headers });
      const token = new URL(scan.json().launchUrl).searchParams.get("movcues_editor_token");
      expect(token).toMatch(/^isc_/);
      const exchange = (host: string) => ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange", headers: { origin: host }, payload: { token } });
      expect((await exchange("https://other.test")).statusCode).toBe(404);
      const access = (await exchange(origin)).json();
      expect(access.version).toBe(1);
      expect((await exchange(origin)).statusCode).toBe(404);
      const scanHeaders = { origin, authorization: `Bearer ${access.token}` };
      const save = (version: number, elements: unknown[]) => ctx.app.inject({ method: "POST", url: "/public/interface-editor/draft", headers: scanHeaders, payload: { version, elements } });
      expect((await save(1, [{ ...button, label: "jane@example.test" }])).statusCode).toBe(400);
      const saved = await save(1, [button]);
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().differences).toEqual({ unchanged: 0, added: 1, missing: 0, changed: 0 });
      expect(await currentInterfacePage(ctx.db, ctx.scope, "/projects/customer-id", false)).toBeNull();
      const load = async () => (await ctx.app.inject({ url, headers: ctx.headers })).json().page;
      const details = await load();
      const id = details.draft.elements[0].id;
      expect(details.draft.elements[0].readable).toBe(false);
      const update = (value: unknown) => ctx.app.inject({ method: "PATCH", url, headers: ctx.headers, payload: value as object });
      const approvedDraft = await update({ version: 2, draft: { ...details.draft, elements: [{ ...button, id, readable: true }] } });
      expect(approvedDraft.statusCode).toBe(200);
      expect((await ctx.app.inject({ method: "POST", url: url + "/approve", headers: ctx.headers, payload: { version: 2 } })).statusCode).toBe(409);
      const approved = await ctx.app.inject({ method: "POST", url: url + "/approve", headers: ctx.headers, payload: { version: 3 } });
      expect(approved.statusCode, approved.body).toBe(200);
      const current = await currentInterfacePage(ctx.db, ctx.scope, "/projects/customer-id", false);
      expect(current?.active.elements[0]).toMatchObject({ id, readable: true });
      const about = interfaceEvidence({ definition: current!.active, name: current!.name }, "Where can I create a project?");
      expect(about.fallback).toContain("Opens the project creation form.");
      expect(about.direct).toBeUndefined();

      const rescanned = await save(4, [{ ...button, description: "" }]);
      expect(rescanned.json().differences).toEqual({ unchanged: 1, added: 0, missing: 0, changed: 0 });
      expect((await load()).draft.elements[0]).toMatchObject({ id, description: button.description, readable: true });
      const { draft } = await load();
      const withdrawn = await update({ version: 5, draft: { ...draft, elements: [{ ...draft.elements[0], readable: false }] } });
      expect(withdrawn.statusCode).toBe(200);
      expect((await load()).active.elements[0].readable).toBe(false);

      const other = await signup(ctx.app);
      const otherHeaders = { authorization: `Bearer ${other.accessToken}` };
      expect((await ctx.app.inject({ url, headers: otherHeaders })).statusCode).toBe(404);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });

  it("treats a route as scoped structural data and refuses claims about unobserved states", () => {
    expect(matchInterfaceRoute("/projects/:projectId", "/projects/1234")).toBe(true);
    expect(matchInterfaceRoute("/projects/:projectId", "/projects/jane%40example.test")).toBe(false);
    expect(matchInterfaceRoute("/projects/:projectId", "/projects/sub/123")).toBe(false);
    expect(observationInput.safeParse({ schemaVersion: 1, page: "/projects/:projectId", revision: randomUUID(), capturedAt: Date.now(), ticket: randomUUID(),
      elements: [{ id: randomUUID(), label: "private name", enabled: true }] }).success).toBe(false);
    const element = { ...button, id: randomUUID(), readable: true, role: "combobox" as const, category: "Controls" as const, label: "Project filter" };
    const definition = { schemaVersion: 1 as const, mode: "live" as const, audience: "all" as const, liveEnabled: true, staleDays: 30,
      skillIds: [], description: "", elements: [element] };
    const approved = interfaceEvidence({ name: "Projects", definition }, "Is the project filter open?");
    expect(approved.direct).toBeUndefined();
    expect(approved.fallback).toContain("can’t verify its current state");
    const current = interfaceEvidence({ name: "Projects", definition, observation: [{ id: element.id, expanded: true }] }, "Is the project filter open?");
    expect(current.direct).toBe("“Project filter” appears open.");
    expect(supportsClaim("“Project filter” appears open.", current.evidence.filter(item => item.kind === "observation"))).toBe(true);
    expect(supportsClaim("The project was archived.", current.evidence.filter(item => item.kind === "observation"))).toBe(false);
  });
});
