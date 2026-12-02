import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createTestApp, signup } from "./helpers.js";
import { env } from "../src/config.js";
import { pageDefinitions, sessionEvents, sites } from "../src/db/schema.js";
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
  it("fills a tagged HTML page and enables its scan only on the configured development origin", async () => {
    const ctx = await setup();
    const localOrigin = "http://127.0.0.1:8080";
    const route = "/examples/plain-html/dashboard.html";
    const config = { NODE_ENV: env.NODE_ENV, INTERFACE_DEV_ORIGIN: env.INTERFACE_DEV_ORIGIN };
    try {
      await ctx.db.update(sites).set({ domain: localOrigin }).where(eq(sites.id, ctx.site.id));
      await ctx.db.insert(pageDefinitions).values({
        siteId: ctx.site.id, name: "Dashboard", rules: [{ id: "dashboard", kind: "include", operator: "equals", value: route }],
      });
      const suggestions = async () => {
        const response = await ctx.app.inject({ url: ctx.base.replace(/\/pages$/, "/tagged-pages"), headers: ctx.headers });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().pages;
      };
      const create = (url = localOrigin + route) => ctx.app.inject({
        method: "POST", url: ctx.base, headers: ctx.headers, payload: { name: "Dashboard", url, route },
      });
      env.NODE_ENV = "development";
      env.INTERFACE_DEV_ORIGIN = undefined;
      expect((await suggestions())[0].sample).toBeNull();
      expect((await create()).statusCode).toBe(400);
      env.INTERFACE_DEV_ORIGIN = localOrigin;
      const [{ sample }] = await suggestions();
      expect(sample).toEqual({ url: localOrigin + route, route });
      expect((await create("http://localhost:8080" + route)).statusCode).toBe(400);
      const created = await create(sample.url);
      expect(created.statusCode, created.body).toBe(201);
      const scan = () => ctx.app.inject({ method: "POST", url: `${ctx.base}/${created.json().page.id}/scan`, headers: ctx.headers });
      const launch = new URL((await scan()).json().launchUrl);
      expect(launch.pathname).toBe(route);
      const exchange = () => ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange",
        headers: { origin: localOrigin }, payload: { token: launch.searchParams.get("movcues_editor_token") } });
      env.NODE_ENV = "production";
      expect((await suggestions())[0].sample).toBeNull();
      expect((await create()).statusCode).toBe(400);
      expect((await scan()).statusCode).toBe(400);
      expect((await exchange()).statusCode).toBe(404);
      env.NODE_ENV = "development";
      expect((await exchange()).json().route).toBe(route);
    } finally {
      Object.assign(env, config);
      await ctx.app.close();
      ctx.cleanup();
    }
  });

  it("scopes scanner exchange, curates a draft and atomically withdraws approval", async () => {
    const ctx = await setup();
    try {
      await ctx.db.insert(pageDefinitions).values({ siteId: ctx.site.id, name: "Projects", rules: [
        { id: "projects", kind: "include", operator: "starts_with", value: "/projects/" },
        { id: "archived", kind: "exclude", operator: "equals", value: "/projects/archived" },
      ] });
      await ctx.db.insert(sessionEvents).values([
        { origin, pagePath: "/projects/example" },
        { origin, pagePath: "/projects/archived" },
        { origin: "https://other.test", pagePath: "/projects/staging" },
      ].map(page => ({ ...page, siteId: ctx.site.id, sessionId: "session", type: "page_view", timestamp: new Date() })));
      const tagged = await ctx.app.inject({ url: ctx.base.replace(/\/pages$/, "/tagged-pages"), headers: ctx.headers });
      expect(tagged.json().pages).toMatchObject([{ name: "Projects",
        sample: { url: origin + "/projects/example", route: "/projects/example" } }]);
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
      expect(saved.json().differences).toMatchObject({ unchanged: 0, added: 1, missing: 0, changed: 0 });
      expect(await currentInterfacePage(ctx.db, ctx.scope, new URL(origin + "/projects/customer-id"), false)).toBeNull();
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
      const current = await currentInterfacePage(ctx.db, ctx.scope, new URL(origin + "/projects/customer-id"), false);
      expect(current?.active.elements[0]).toMatchObject({ id, readable: true });
      const about = interfaceEvidence({ definition: current!.active, name: current!.name }, "Where can I create a project?");
      expect(about.fallback).toContain("Opens the project creation form.");
      expect(about.direct).toBeUndefined();

      const rescanned = await save(4, [{ ...button, description: "" }]);
      expect(rescanned.json().differences).toMatchObject({ unchanged: 1, added: 0, missing: 0, changed: 0 });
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

  it("uses bounded matching on related approved pages without forwarding locators", () => {
    const create = { ...button, id: randomUUID(), readable: true, parentLabel: "Project tools", region: "top-right" as const,
      selectors: ['[data-testid="create-project"]'] };
    const parent = { ...button, id: randomUUID(), readable: true, role: "navigation" as const, label: "Project tools" };
    const definition = { schemaVersion: 1 as const, mode: "curated" as const, audience: "all" as const, liveEnabled: false,
      staleDays: 30, skillIds: [], description: "", elements: [] };
    const result = interfaceEvidence({ name: "Dashboard", definition,
      related: [{ name: "Projects", route: "/projects", definition: { ...definition, elements: [create, parent] } }],
    }, "How do I create one?\nWhere do I manage projects?");
    expect(result.fallback).toContain("upper right");
    expect(result.evidence[0]).toMatchObject({ kind: "interface", context: { page: "Projects", parent: "Project tools", region: "top-right" } });
    expect(JSON.stringify(result.evidence)).not.toContain("data-testid");
    expect(result.evidence.some(item => item.kind === "observation")).toBe(false);
  });
});

describe("visitor screen access", () => {
  it("binds each observation to a consent, approved revision, route and single turn without persisting snapshots", async () => {
    const ctx = await setup();
    try {
      const element = { ...button, id: randomUUID(), readable: true, role: "combobox", label: "Project filter", description: "Changes which projects the list shows." };
      const registration = await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers,
        payload: { name: "Projects", url: origin + "/projects/example", route: "/projects/:projectId", mode: "live" } });
      expect(registration.statusCode).toBe(201);
      const pageUrl = `${ctx.base}/${registration.json().page.id}`;
      const draft = (await ctx.app.inject({ url: pageUrl, headers: ctx.headers })).json().page.draft;
      expect((await ctx.app.inject({ method: "PATCH", url: pageUrl, headers: ctx.headers,
        payload: { version: 1, draft: { ...draft, liveEnabled: true, elements: [element] } } })).statusCode).toBe(200);
      const published = await ctx.app.inject({ method: "POST", url: pageUrl + "/approve", headers: ctx.headers, payload: { version: 2 } });
      expect(published.statusCode).toBe(200);
      const revision = published.json().page.revision;
      const experiences = `/orgs/${ctx.owner.org.id}/sites/${ctx.site.id}/experiences`;
      const created = await ctx.app.inject({ method: "POST", url: experiences, headers: ctx.headers, payload: { kind: "widget", widgetType: "geo_agent", name: "Test Geo", builderMode: "geo_agent" } });
      expect(created.statusCode, created.body).toBe(201);
      const widget = created.json();
      const publishedWidget = await ctx.app.inject({ method: "POST", url: `${experiences}/${widget.id}/publish`, headers: ctx.headers,
        payload: { draftVersionId: widget.draftVersion.id, revision: widget.draftVersion.revision } });
      expect(publishedWidget.statusCode, publishedWidget.body).toBe(200);
      const publicApi = `/public/sites/${ctx.site.siteId}/geo-agent/${widget.id}`;
      const dynamic = origin + "/projects/example-record";
      const query = (url: string) => "?url=" + encodeURIComponent(url);
      const session = await ctx.app.inject({ method: "POST", url: publicApi + "/session", headers: { origin }, payload: { url: dynamic } });
      expect(session.statusCode, session.body).toBe(200);
      expect(session.json().screen).toEqual({ page: "/projects/:projectId", revision });
      expect(session.body).not.toContain("example-record");
      const visitor = { origin, authorization: `Bearer ${session.json().token}` };
      const call = (method: "POST" | "GET" | "DELETE", path: string, payload?: object, url = dynamic) =>
        ctx.app.inject({ method, url: publicApi + path + query(url), headers: visitor, payload });
      const conversation = (await call("POST", "/conversations")).json().conversationId;
      const path = "/conversations/" + conversation;
      const cap = path + "/screen-access";
      const getTicket = (consent: string, requestId: string) => call("POST", cap + "/ticket", { consent, requestId }, origin + "/projects/item");
      const ask = async (requestId: string, screen?: object, url = dynamic) => {
        const result = await call("POST", path + "/messages", { question: "Is the project filter open?", requestId, ...(screen && { screen }) }, url);
        expect(result.statusCode, result.body).toBe(200);
        return JSON.parse(result.body.trim().split("\n").at(-1)!).result.message as string;
      };
      expect((await getTicket(randomUUID(), randomUUID())).statusCode).toBe(403);
      expect(await ask(randomUUID())).toContain("can’t verify its current state");
      expect((await call("POST", cap, { revision }, origin + "/unregistered")).statusCode).toBe(403);
      const granted = await call("POST", cap, { revision }, origin + "/projects/item");
      expect(granted.statusCode, granted.body).toBe(200);
      const consent = granted.json().consent;
      const requestId = randomUUID();
      const ticketResponse = await getTicket(consent, requestId);
      expect(ticketResponse.statusCode, ticketResponse.body).toBe(200);
      const { ticket, policy } = ticketResponse.json();
      expect(policy).toMatchObject({ page: "/projects/:projectId", mode: "live", elements: [{ id: expect.stringMatching(/^[a-f0-9]{32}$/), label: element.label }] });
      expect(policy.elements[0].id).not.toBe(element.id);
      const snapshot = { schemaVersion: 1, page: policy.page, revision, ticket, capturedAt: Date.now(), elements: [{ id: policy.elements[0].id, expanded: true }] };
      expect(await ask(randomUUID(), snapshot)).toContain("can’t verify its current state");
      expect(await ask(requestId, snapshot)).toBe("“Project filter” appears open.");
      expect(await ask(randomUUID(), snapshot)).toContain("can’t verify its current state");
      expect(ctx.generate).not.toHaveBeenCalled();

      const location = await call("POST", path + "/messages", { question: "Use the show me guidance skill to locate Project filter", requestId: randomUUID() });
      const [action] = JSON.parse(location.body.trim().split("\n").at(-1)!).result.actions;
      expect(action).toMatchObject({ type: "highlight_element", label: "Show me where" });
      expect(Object.keys(action)).toHaveLength(4);
      expect((await call("POST", path + "/highlight", { actionId: randomUUID(), consent })).statusCode).toBe(410);
      expect((await call("POST", path + "/highlight", { actionId: action.actionId, consent: randomUUID() })).statusCode).toBe(403);
      expect((await call("POST", path + "/highlight", { actionId: action.actionId, consent, selectors: [".secret"] })).statusCode).toBe(400);
      const target = await call("POST", path + "/highlight", { actionId: action.actionId, consent });
      expect(target.statusCode, target.body).toBe(200);
      expect(target.json().target).toMatchObject({ label: "Project filter", role: "combobox" });

      const forgedRequest = randomUUID();
      const forged = (await getTicket(consent, forgedRequest)).json();
      expect(await ask(forgedRequest, { ...snapshot, ticket: forged.ticket, elements: [{ id: "a".repeat(32), expanded: true }] })).toContain("can’t verify");
      const rawRequest = randomUUID();
      const raw = (await getTicket(consent, rawRequest)).json();
      expect(raw.policy.elements[0].id).not.toBe(policy.elements[0].id);
      expect(await ask(rawRequest, { ...snapshot, ticket: raw.ticket, elements: [{ id: raw.policy.elements[0].id, value: "private fixture" }] })).toContain("can’t verify");

      const staleRequest = randomUUID();
      const stale = (await getTicket(consent, staleRequest)).json();
      expect(await ask(staleRequest, { ...snapshot, ticket: stale.ticket, capturedAt: Date.now() - 60_000, elements: [{ id: stale.policy.elements[0].id, expanded: true }] })).toContain("can’t verify");
      expect((await call("DELETE", cap, { consent }, origin + "/projects/item")).statusCode).toBe(204);
      expect((await getTicket(consent, randomUUID())).statusCode).toBe(403);
      const beforeWithdrawal = (await call("POST", cap, { revision }, origin + "/projects/item")).json().consent;
      const withdrawnRequest = randomUUID();
      const withdrawnTicket = (await getTicket(beforeWithdrawal, withdrawnRequest)).json();
      const disabled = await ctx.app.inject({ method: "PATCH", url: pageUrl, headers: ctx.headers, payload: { version: 3, enabled: false } });
      expect(disabled.statusCode).toBe(200);
      expect(await ask(withdrawnRequest, { ...snapshot, ticket: withdrawnTicket.ticket, elements: [{ id: withdrawnTicket.policy.elements[0].id, expanded: true }] })).not.toContain("appears open");
      expect((await getTicket(beforeWithdrawal, randomUUID())).statusCode).toBe(403);
      expect((await call("POST", path + "/highlight", { actionId: action.actionId, consent: beforeWithdrawal })).statusCode).toBe(403);
      const stored = await ctx.db.query.geoAgentTurns.findMany();
      const serialized = JSON.stringify(stored);
      for (const forbidden of ["private fixture", "example-record", ticket, element.id]) expect(serialized).not.toContain(forbidden);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });
});
