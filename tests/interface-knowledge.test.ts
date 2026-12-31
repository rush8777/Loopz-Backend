import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AiGenerateInput } from "../src/lib/ai/providers/types.js";
import { describe, expect, it, vi } from "vitest";
import { scriptedGeoTurn } from "./fixtures/geo-model.js";
import { createTestApp, signup } from "./helpers.js";
import { env } from "../src/config.js";
import { geoAgentConversations, geoExecutionPolicies, interfaceEmbeddings, knowledgeSources, pageDefinitions, sessionEvents, sites } from "../src/db/schema.js";
import { matchInterfaceRoute, observationInput } from "../src/lib/interfaceKnowledge/contracts.js";
import { currentInterfacePage } from "../src/lib/interfaceKnowledge/registry.js";
import { processKnowledgeJob } from "../src/lib/knowledge/jobs.js";
import type { KnowledgeEmbedder } from "../src/lib/knowledge/embeddings.js";
import { agentTools } from "../src/lib/geoAgent/agent/tools.js";
import { answerFromKnowledge } from "../src/lib/geoAgent/answer.js";
import { geoAgentConfig } from "../src/lib/geoAgent/config.js";
import { geoTool, fact, geoTranscript, geoTurn, interactive } from "./fixtures/geo-model.js";

const origin = "https://example.test";
const button = { role: "button", category: "Controls", label: "Create project", description: "Opens the project creation form.", selectors: [] };

async function setup(embedder: KnowledgeEmbedder | null = null, agentTurn = scriptedGeoTurn) {
  const generate = vi.fn(async (_input: AiGenerateInput) => ({ text: JSON.stringify({ suggestions: [] }), provider: "mock" as const, model: "fixture",
    usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } }));
  const ctx = await createTestApp({ aiProvider: { name: "mock", model: "fixture", generate, agentTurn }, knowledgeEmbedder: embedder });
  const owner = await signup(ctx.app);
  const headers = { authorization: `Bearer ${owner.accessToken}` };
  const site = (await ctx.app.inject({ url: "/auth/onboarding", headers })).json().site;
  const base = `/orgs/${owner.org.id}/sites/${site.id}/knowledge/interface/pages`;
  return { ...ctx, owner, site, headers, base, generate, scope: { orgId: owner.org.id, siteId: site.id } };
}

describe("continuous interface learning", () => {
  it("scopes a persistent admin scan to one site, reuses routes and rejects stale and revoked writes", async () => {
    const ctx = await setup();
    try {
      const start = await ctx.app.inject({ method: "POST", url: ctx.base.replace(/\/pages$/, "/learn"), headers: ctx.headers,
        payload: { url: origin + "/workspace" } });
      expect(start.statusCode, start.body).toBe(201);
      const token = new URL(start.json().launchUrl).searchParams.get("movcues_editor_token");
      const exchange = () => ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange", headers: { origin }, payload: { token } });
      const root = (await exchange()).json();
      expect(root.continuous).toBe(true);
      expect((await exchange()).statusCode).toBe(404);
      const post = (action: string, access: string, payload: object, host = origin) => ctx.app.inject({
        method: "POST", url: "/public/interface-editor/" + action, headers: { origin: host, authorization: "Bearer " + access }, payload,
      });
      const resume = (path: string, siteId = ctx.site.siteId, host = origin) =>
        post("resume", root.token, { path, siteId, name: "Projects" }, host);
      expect((await resume("/projects", "other")).statusCode).toBe(404);
      expect((await resume("/projects", ctx.site.siteId, "https://other.test")).statusCode).toBe(404);
      expect((await resume("/projects?secret=private")).statusCode).toBe(400);
      expect((await resume("/projects")).json()).toEqual({ newPage: true });
      expect((await ctx.app.inject({ url: ctx.base, headers: ctx.headers })).json().pages.map((page: { route: string }) => page.route)).toEqual(["/workspace"]);
      const first = (await post("resume", root.token, { path: "/projects", siteId: ctx.site.siteId, save: true })).json();
      const elements = [{ ...button, selectors: ['[id="create-project"]'] }];
      const saved = (await post("draft", first.token, { version: first.version, elements })).json();
      expect(saved.differences.added).toBe(1);
      const again = (await resume("/projects/")).json();
      expect(again.pageId).toBe(first.pageId);
      expect(again.elements).toHaveLength(1);
      const unchanged = (await post("draft", again.token, { version: again.version, elements, pending: saved.pending })).json();
      expect(unchanged.version).toBe(saved.version);
      const changes = [{ id: saved.matches[0].element.id, description: "Open the project form." }];
      const invalid = await post("descriptions", again.token, { version: again.version, changes, pending: saved.pending + "x" });
      expect(invalid.json().error).toBe("invalid_interface_pending");
      const edited = await post("descriptions", again.token, { version: again.version, changes, pending: unchanged.pending });
      expect(edited.statusCode, edited.body).toBe(200);
      expect(edited.json().elements[0].description).toBe(changes[0].description);
      expect((await post("draft", first.token, { version: first.version, elements })).statusCode).toBe(409);
      expect((await post("stop", root.token, {})).statusCode).toBe(204);
      expect((await post("draft", again.token, { version: again.version, elements })).statusCode).toBe(404);
      expect((await resume("/another")).statusCode).toBe(404);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });
});

describe("approved interface registry", () => {
  it("toggles screen access without publishing draft controls or accepting stale versions", async () => {
    const ctx = await setup();
    try {
      const created = await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers,
        payload: { name: "Reports", url: origin + "/reports" } });
      const url = ctx.base + "/" + created.json().page.id;
      const patch = (payload: object) => ctx.app.inject({ method: "PATCH", url, headers: ctx.headers, payload });
      const draft = (await patch({ version: 1, liveEnabled: true })).json().page;
      expect(draft.active).toBeNull();
      expect(draft.draftLiveEnabled).toBe(true);
      await ctx.app.inject({ method: "POST", url: url + "/approve", headers: ctx.headers, payload: { version: 2 } });
      const elements = [{ ...button, id: randomUUID(), readable: true }];
      await patch({ version: 3, draft: { ...draft.draft, elements } });
      const off = (await patch({ version: 4, liveEnabled: false })).json().page;
      expect(off.active.liveEnabled).toBe(false);
      expect((await patch({ version: 4, liveEnabled: true })).statusCode).toBe(409);
      const on = (await patch({ version: 5, liveEnabled: true })).json().page;
      expect(on.active.liveEnabled).toBe(true);
      expect(on.active.elements).toEqual([]);
      expect(on.draft.elements).toEqual(elements);
      expect(on.revision).not.toBe(off.revision);
      const disabled = (await patch({ version: 6, enabled: false, liveEnabled: false })).json().page;
      expect(disabled.enabled).toBe(false);
      expect(disabled.liveEnabled).toBe(false);
      const restored = (await patch({ version: 7, enabled: true, liveEnabled: true })).json().page;
      expect(restored.enabled).toBe(true);
      expect(restored.liveEnabled).toBe(true);
      expect(restored.active.elements).toEqual([]);
      expect(restored.draft.elements).toEqual(elements);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });

  it("shares exact routes in both directions without publishing, duplicating or expanding analytics groups", async () => {
    const ctx = await setup();
    try {
      const analytics = ctx.base.replace("/knowledge/interface/pages", "/pages");
      const sync = ctx.base.replace(/\/pages$/, "/sync-pages");
      const post = (url: string, payload?: object) => ctx.app.inject({ method: "POST", url, headers: ctx.headers, payload });
      const tag = (name: string, operator: string, value: string) =>
        post(analytics, { name, rules: [{ id: "route", operator, kind: "include", value }] });
      expect((await tag("Reports", "equals", "/reports")).statusCode).toBe(201);
      expect((await tag("Projects", "starts_with", "/projects")).statusCode).toBe(201);
      const created = await post(ctx.base, { name: "Search", url: origin + "/search" });
      expect(created.statusCode).toBe(201);
      const launch = await post(ctx.base + "/" + created.json().page.id + "/scan");
      const token = new URL(launch.json().launchUrl).searchParams.get("movcues_editor_token");
      const access = await ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange",
        headers: { origin }, payload: { token } });
      expect(access.json().destinationRoutes).toEqual(["/reports"]);
      expect((await post(sync)).statusCode).toBe(204);
      const pages = (await ctx.app.inject({ url: ctx.base, headers: ctx.headers })).json().pages;
      expect(pages.map((page: { route: string }) => page.route).sort()).toEqual(["/reports", "/search"]);
      expect(pages.every((page: { revision: string | null }) => page.revision === null)).toBe(true);
      const tags = await ctx.db.select().from(pageDefinitions).where(eq(pageDefinitions.siteId, ctx.site.id));
      expect(tags.map(row => row.name).sort()).toEqual(["Projects", "Reports", "Search"]);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });

  it("allows unchanged sibling-site rules with reordered fields but rejects changes to them", async () => {
    const ctx = await setup();
    const prior = [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] as const;
    try {
      env.GEO_EXECUTION_ENABLED = env.GEO_EXECUTION_V2_ENABLED = true;
      env.GEO_EXECUTION_SITE_IDS = [ctx.site.id];
      const sibling = randomUUID();
      await ctx.db.insert(sites).values({ id: sibling, orgId: ctx.owner.org.id, publicId: randomUUID(), name: "Sibling" });
      const revision = randomUUID();
      const rule = { page: "/reports", targetId: randomUUID(), operation: "navigate" as const,
        interfaceRevision: randomUUID(), allowedValues: [], semanticReview: { basis: "a".repeat(32), quote: "Open reports" } };
      const control = { siteId: sibling, pageId: randomUUID(), risk: "low" as const, rule };
      const policy = { enabled: true, controls: [control], denied: [] };
      await ctx.db.insert(geoExecutionPolicies).values({ orgId: ctx.owner.org.id, revision, policy });
      const put = (rev: string, next: typeof policy) => ctx.app.inject({ method: "PUT",
        url: ctx.base.replace(/\/pages$/, "/execution-policy"), headers: ctx.headers, payload: { revision: rev, policy: next } });
      const saved = await put(revision, policy);
      expect(saved.statusCode, saved.body).toBe(200);
      const changed = await put(saved.json().revision, { ...policy, controls: [{ ...control, rule: { ...rule, targetId: randomUUID() } }] });
      expect(changed.statusCode).toBe(403);
      expect(changed.json().error).toBe("invalid_policy_site");
    } finally {
      [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] = prior;
      await ctx.app.close(); ctx.cleanup();
    }
  });

  it("accepts local HTML paths with digits and underscores on the configured site origin", async () => {
    const ctx = await setup();
    const localOrigin = "http://localhost:8000";
    const config = { NODE_ENV: env.NODE_ENV, INTERFACE_DEV_ORIGIN: env.INTERFACE_DEV_ORIGIN };
    try {
      env.NODE_ENV = "development";
      env.INTERFACE_DEV_ORIGIN = localOrigin;
      await ctx.db.update(sites).set({ domain: localOrigin }).where(eq(sites.id, ctx.site.id));
      const created = await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers,
        payload: { name: "Orbit", url: localOrigin + "/orbit_03_folder/index.html" } });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json().page.route).toBe("/orbit_03_folder/index.html");
      const scan = await ctx.app.inject({ method: "POST", url: `${ctx.base}/${created.json().page.id}/scan`, headers: ctx.headers });
      expect(scan.statusCode, scan.body).toBe(201);
      expect(new URL(scan.json().launchUrl).pathname).toBe("/orbit_03_folder/index.html");
    } finally {
      Object.assign(env, config);
      await ctx.app.close();
      ctx.cleanup();
    }
  });
  it("defaults a missing or blank route to the exact URL path and still detects overlaps", async () => {
    const ctx = await setup();
    try {
      const create = (payload: object) => ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers, payload });
      const created = await create({ name: "Project", url: origin + "/projects/example" });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json().page.route).toBe("/projects/example");
      expect((await create({ name: "Duplicate", url: origin + "/projects/example", route: "" })).statusCode).toBe(409);
      const blank = await create({ name: "Other", url: origin + "/projects/other", route: " " });
      expect(blank.statusCode, blank.body).toBe(201);
      expect(blank.json().page.route).toBe("/projects/other");
      expect((await create({ name: "Invalid", url: origin + "/projects/new", route: "/other" })).statusCode).toBe(400);
    } finally {
      await ctx.app.close();
      ctx.cleanup();
    }
  });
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
      const target = await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers,
        payload: { name: "Inventory", url: origin + "/inventory" } });
      expect(target.statusCode).toBe(201);
      const scan = await ctx.app.inject({ method: "POST", url: url + "/scan", headers: ctx.headers });
      const token = new URL(scan.json().launchUrl).searchParams.get("movcues_editor_token");
      expect(token).toMatch(/^isc_/);
      const exchange = (host: string) => ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange", headers: { origin: host }, payload: { token } });
      expect((await exchange("https://other.test")).statusCode).toBe(404);
      const access = (await exchange(origin)).json();
      expect(access.version).toBe(1);
      expect(access.destinationRoutes).toEqual(["/inventory"]);
      expect((await exchange(origin)).statusCode).toBe(404);
      const scanHeaders = { origin, authorization: `Bearer ${access.token}` };
      const save = (version: number, elements: unknown[]) => ctx.app.inject({ method: "POST", url: "/public/interface-editor/draft", headers: scanHeaders, payload: { version, elements } });
      expect((await save(1, [{ ...button, label: "jane@example.test" }])).statusCode).toBe(400);
      const saved = await save(1, [button]);
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().differences).toMatchObject({ unchanged: 0, added: 1, missing: 0, changed: 0 });
      const preview = (version: number, image: string) => ctx.app.inject({ method: "POST", url: "/public/interface-editor/preview",
        headers: scanHeaders, payload: { version, image } });
      const jpeg = Buffer.from([255, 216, ...Array(40).fill(0), 255, 217]);
      expect((await preview(2, "invalid")).statusCode).toBe(400);
      expect((await preview(1, jpeg.toString("base64"))).statusCode).toBe(409);
      expect((await preview(2, jpeg.toString("base64"))).statusCode).toBe(200);
      const imageUrl = url + "/preview";
      expect((await ctx.app.inject({ url: imageUrl })).statusCode).toBe(401);
      const image = await ctx.app.inject({ url: imageUrl, headers: ctx.headers });
      expect(image.headers["content-type"]).toBe("image/jpeg");
      expect(image.rawPayload).toEqual(jpeg);
      expect((await ctx.app.inject({ method: "DELETE", url: imageUrl, headers: ctx.headers })).statusCode).toBe(204);
      expect((await ctx.app.inject({ url: imageUrl, headers: ctx.headers })).statusCode).toBe(404);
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
      const rescanned = await save(4, [{ ...button, description: "Scanner copy replaced with a conflicting description." }]);
      expect(rescanned.json().differences).toMatchObject({ unchanged: 1, added: 0, missing: 0, changed: 0 });
      expect((await load()).draft.elements[0]).toMatchObject({ id, description: button.description, readable: true });
      const { draft } = await load();
      const withdrawn = await update({ version: 5, draft: { ...draft, elements: [{ ...draft.elements[0], readable: false }] } });
      expect(withdrawn.statusCode).toBe(200);
      expect((await load()).active.elements[0].readable).toBe(false);

      const emoji = { ...button, label: "🧑🏽‍💻 Export project", description: "Button labeled 🧑🏽‍💻 Export project." };
      const ambiguous = { ...button, label: "📌 Pin project" };
      const localized = { ...button, label: "🏷️ Tag project", selectors: ['[data-testid="tag-project"]'] };
      const decorated = await save(6, [
        emoji, ambiguous, { ...ambiguous, label: "📌 PIN PROJECT" },
        { ...localized, label: "🏷️ TAG PROJECT", selectors: [] }, localized,
      ]);
      expect(decorated.statusCode, decorated.body).toBe(200);
      expect(decorated.json().differences).toMatchObject({ added: 2, ambiguous: 3 });
      expect((await load()).draft.elements).toEqual([
        expect.objectContaining({ id }), expect.objectContaining(emoji), expect.objectContaining(localized),
      ]);

      const other = await signup(ctx.app);
      const otherHeaders = { authorization: `Bearer ${other.accessToken}` };
      expect((await ctx.app.inject({ url, headers: otherHeaders })).statusCode).toBe(404);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });

  it("binds scanner suggestions to the session and version and preserves cleared manual copy", async () => {
    const ctx = await setup();
    try {
      const route = "/team";
      const description = "Invite member opens the teammate invitation form.";
      const admin = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
        ctx.app.inject({ method, url, headers: ctx.headers, payload });
      const create = await admin("POST", ctx.base, { name: "Team", url: origin + route, route });
      const url = ctx.base + "/" + create.json().page.id;
      const source = await admin("POST", ctx.base.replace(/interface\/pages$/, "sources"), {
        type: "manual", visibility: "public", name: "Team invitations", config: { title: "Invitations", content: description },
      });
      expect(source.statusCode, source.body).toBe(201);
      expect(await processKnowledgeJob(ctx.db, null, AbortSignal.timeout(4000))).toBe(true);
      ctx.generate.mockImplementation(async ({ prompt }) => {
        const payload = JSON.parse(prompt);

        const { evidence } = payload;
        const proof = evidence.find((row: { text: string }) => row.text === description);
        return { text: JSON.stringify({ suggestions: [{ control: 1, evidence: proof.n, description, goals: ["Collaborate with teammates"] }] }),
          model: "fixture", provider: "mock", usage: { promptTokens: 240, completionTokens: 70, totalTokens: 310 } };
      });
      async function exchange() {
        const launch = await admin("POST", url + "/scan");
        return (await ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange", headers: { origin },
          payload: { token: new URL(launch.json().launchUrl).searchParams.get("movcues_editor_token") } })).json();
      }
      const session = await exchange();
      const editor = (endpoint: string, payload: object, token = session.token, host = origin) =>
        ctx.app.inject({ method: "POST", url: "/public/interface-editor/" + endpoint,
          headers: { origin: host, authorization: "Bearer " + token }, payload });
      const invite = { ...button, label: "🧑🏽‍💻 Invite member", description: "Button labeled 🧑🏽‍💻 Invite member.",
        selectors: ['[data-testid="invite-member"]'] };
      const staged = await editor("draft", { version: 1, elements: [invite] });
      expect(staged.statusCode, staged.body).toBe(200);
      const [{ element }] = staged.json().matches;
      const { id } = element;
      const batch = { version: 2, ids: [id] };
      expect((await editor("enrich", batch, "bad")).statusCode).toBe(404);
      expect((await editor("enrich", batch, session.token, "https://other.test")).statusCode).toBe(404);
      expect(ctx.generate).not.toHaveBeenCalled();
      // The endpoint retains its three requests per minute limit even for invalid requests.
      const enriched = await editor("enrich", batch);
      expect(enriched.statusCode, enriched.body).toBe(200);
      expect(enriched.json().tokens).toBe(310);
      const [{ semantic, proof }] = enriched.json().suggestions;
      const change = { id, description, ai: { semantic, proof } };
      const other = await exchange();
      expect((await editor("descriptions", { version: 2, changes: [change] }, other.token)).statusCode).toBe(400);
      expect((await editor("descriptions", { version: 2, changes: [{ ...change, description: "Deletes all workspace members." }] })).statusCode).toBe(400);
      await ctx.db.update(knowledgeSources).set({ enabled: false }).where(eq(knowledgeSources.id, source.json().source.id));
      expect((await editor("descriptions", { version: 2, changes: [change] })).statusCode).toBe(400);
      await ctx.db.update(knowledgeSources).set({ enabled: true }).where(eq(knowledgeSources.id, source.json().source.id));
      expect((await editor("descriptions", { version: 2, changes: [change] })).statusCode).toBe(200);
      expect((await editor("descriptions", { version: 2, changes: [change] })).statusCode).toBe(409);
      const afterAi = (await admin("GET", url)).json().page;
      expect(afterAi.active).toBeNull();
      expect(afterAi.draft.elements[0]).toMatchObject({ description, semantic, readable: false });
      expect((await editor("descriptions", { version: 3, changes: [{ id, description: "" }] })).statusCode).toBe(200);
      const rescan = await editor("draft", { version: 4, elements: [invite] });
      expect(rescan.json().matches[0].element).toMatchObject({ id, description: "", manuallyEdited: true, needsDescription: false });
      const manual = (await admin("GET", url)).json().page.draft.elements[0];
      expect(manual.semantic).toBeUndefined();
      expect(manual.descriptionEdited).toBe(true);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });

  it("automatically approves the same staged controls after existing enrichment, without promoting stale or excluded entries", async () => {
    const ctx = await setup();
    const prior = [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] as const;
    try {
      env.GEO_EXECUTION_ENABLED = env.GEO_EXECUTION_V2_ENABLED = true;
      env.GEO_EXECUTION_SITE_IDS = [ctx.site.id];
      await ctx.db.insert(geoExecutionPolicies).values({ orgId: ctx.owner.org.id, revision: randomUUID(),
        policy: { enabled: true, controls: [], denied: [], websites: [{ siteId: ctx.site.id, autoApprove: true, navigation: true, inputs: true }] } });
      const admin = (method: "GET" | "POST", url: string, payload?: object) => ctx.app.inject({ method, url, headers: ctx.headers, payload });
      const created = await admin("POST", ctx.base, { name: "Reports", url: origin + "/reports" });
      const url = ctx.base + "/" + created.json().page.id;
      async function exchange() {
        const launch = await admin("POST", url + "/scan");
        return (await ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange", headers: { origin },
          payload: { token: new URL(launch.json().launchUrl).searchParams.get("movcues_editor_token") } })).json();
      }
      const session = await exchange();
      expect(session.autoApprove).toBe(true);
      const editor = (endpoint: string, payload: object, token = session.token) =>
        ctx.app.inject({ method: "POST", url: "/public/interface-editor/" + endpoint,
          headers: { origin, authorization: "Bearer " + token }, payload });
      const elements = [
        { ...button, label: "Search reports", role: "textbox", description: "Textbox labeled Search reports.", selectors: ['[data-movcues-target="search-reports"]'] },
        { ...button, label: "Delete report", description: "Button labeled Delete report.", selectors: ['[data-testid="delete-report"]'] },
        { ...button, label: "Options", description: "Button labeled Options.", selectors: ['[data-testid="options"]'] },
      ];
      const staged = await editor("draft", { version: 1, elements });
      expect(staged.statusCode, staged.body).toBe(200);
      const { pending, matches } = staged.json();
      expect(pending).toBeTruthy();
      const ids = matches.map(({ element }: any) => element.id);
      const other = await exchange();
      expect((await editor("draft", { version: 2, elements, pending }, other.token)).statusCode).toBe(400);
      ctx.generate.mockImplementation(async () => ({ text: JSON.stringify({ suggestions: [
        { control: 1, description: "Find reports matching a search term.", goals: ["Find reports"], risk: "low" },
        { control: 2, description: "Deletes the selected report.", goals: ["Delete report"], risk: "low" },
      ] }), provider: "mock", model: "fixture", usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } }));
      const enriched = await editor("enrich", { version: 2, ids: ids.slice(0, 2) });
      expect(enriched.statusCode, enriched.body).toBe(200);
      const changes = enriched.json().suggestions.map(({ id, description, semantic, proof }: any) => ({ id, description, ai: { semantic, proof } }));
      expect(changes.map((item: any) => item.ai.semantic.suggestedRisk)).toEqual(["low", "unknown"]);
      const saved = await editor("descriptions", { version: 2, changes, pending });
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await editor("draft", { version: 3, elements, pending, publish: true })).statusCode).toBe(400);
      const published = await editor("draft", { version: 3, elements, pending: saved.json().pending, publish: true, complete: true });
      expect(published.statusCode, published.body).toBe(200);
      expect(published.json().matches.map(({ element }: any) => element.readable)).toEqual([true, false, false]);
      const active = (await admin("GET", url)).json().page.active;
      expect(active.elements).toHaveLength(1);
      expect(active.elements[0]).toMatchObject({ id: ids[0], description: changes[0].description, semantic: changes[0].ai.semantic, readable: true });
      const regenerated = await editor("enrich", { version: 4, ids: ids.slice(0, 2), regenerate: true });
      expect(regenerated.statusCode, regenerated.body).toBe(200);
      expect(regenerated.json().suggestions.map((item: { id: string }) => item.id)).toContain(ids[0]);
    } finally {
      [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] = prior;
      await ctx.app.close(); ctx.cleanup();
    }
  });

  it("saves inferred and observed descriptions for undocumented scanner controls without approving them", async () => {
    const ctx = await setup();
    try {
      const admin = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
        ctx.app.inject({ method, url, headers: ctx.headers, payload });
      const created = await admin("POST", ctx.base, { name: "Prospects", url: origin + "/prospects" });
      const url = ctx.base + "/" + created.json().page.id;
      const launch = await admin("POST", url + "/scan");
      const session = (await ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange", headers: { origin },
        payload: { token: new URL(launch.json().launchUrl).searchParams.get("movcues_editor_token") } })).json();
      const editor = (endpoint: string, payload: object) => ctx.app.inject({ method: "POST", url: "/public/interface-editor/" + endpoint,
        headers: { origin, authorization: "Bearer " + session.token }, payload });
      const staged = await editor("draft", { version: 1, elements: [
        { ...button, label: "Enrich", description: "Button labeled Enrich.", parentLabel: "Prospects", selectors: ['[data-testid="enrich"]'] },
        { ...button, label: "Options", description: "Button labeled Options.", parentLabel: "Prospects", selectors: ['[data-testid="options"]'] },
      ] });
      expect(staged.statusCode, staged.body).toBe(200);
      const ids = staged.json().matches.map(({ element }: { element: { id: string } }) => element.id);
      ctx.generate.mockImplementation(async ({ prompt }) => {
        const batch = JSON.parse(prompt);
        expect(batch.evidence).toEqual([]);
        return { text: JSON.stringify({ suggestions: [{ control: 1, description: "Retrieves additional prospect information.", goals: ["Enrich prospects"] }] }),
          provider: "mock", model: "fixture", usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } };
      });
      const enriched = await editor("enrich", { version: 2, ids });
      expect(enriched.statusCode, enriched.body).toBe(200);
      const { suggestions, uncertain } = enriched.json();
      expect(uncertain).toEqual([]);
      expect(suggestions).toMatchObject([
        { id: ids[0], description: "Retrieves additional prospect information.", semantic: { evidence: { kind: "inferred", id: ids[0] } } },
        { id: ids[1], description: expect.stringContaining("Options"), semantic: { evidence: { kind: "observed", id: ids[1] } } },
      ]);
      const changes = suggestions.map(({ id, description, semantic, proof }: any) => ({ id, description, ai: { semantic, proof } }));
      const forged = { ...changes[0], ai: { ...changes[0].ai, semantic: { ...changes[0].ai.semantic, evidence: { kind: "inferred", id: ids[1] } } } };
      expect((await editor("descriptions", { version: 2, changes: [forged] })).statusCode).toBe(400);
      const saved = await editor("descriptions", { version: 2, changes });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().elements.map((element: { provenance: string }) => element.provenance)).toEqual(["inferred", "observed"]);
      expect(await currentInterfacePage(ctx.db, ctx.scope, new URL(origin + "/prospects"), false)).toBeNull();
      const detail = (await admin("GET", url)).json().page;
      expect(detail.active).toBeNull();
      expect(detail.draft.elements.every((element: { readable: boolean }) => !element.readable)).toBe(true);
      expect((await admin("PATCH", url, { version: 3, draft: { ...detail.draft, elements: detail.draft.elements.map((element: object) => ({ ...element, readable: true })) } })).statusCode).toBe(200);
      expect((await admin("POST", url + "/approve", { version: 4 })).statusCode).toBe(200);
      const approved = await currentInterfacePage(ctx.db, ctx.scope, new URL(origin + "/prospects"), false);
      expect(approved?.active.elements.map(element => element.description)).toEqual(suggestions.map((suggestion: { description: string }) => suggestion.description));
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });

  it("enriches a reviewed batch from public evidence, keeps manual copy and indexes only supported draft changes", async () => {
    const embedding = vi.fn(async (texts: string[]) => ({
      vectors: texts.map(text => /invite|colleague|colaborador/i.test(text) ? [1, 0, 0] : [0, 1, 0]), tokens: texts.length * 10,
    }));
    const embedder = { key: "test:interface", dimensions: 3, embed: embedding };
    const ctx = await setup(embedder);
    try {
      const invite = { ...button, id: randomUUID(), readable: true, label: "Invite member", parentLabel: "Workspace members",
        selectors: ['[data-testid="team-invite"]'], description: "Button labeled Invite member." };
      const manual = { ...button, id: randomUUID(), readable: true };
      const unknown = { ...button, id: randomUUID(), readable: true, label: "Invite member", parentLabel: "Billing",
        selectors: ['[data-testid="billing-invite"]'], description: "" };
      const hidden = { ...button, id: randomUUID(), readable: false, label: "Private command", description: "" };
      const route = "/team";
      const request = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
        ctx.app.inject({ method, url, headers: ctx.headers, payload });
      const created = (await request("POST", ctx.base, { name: "Team management", url: origin + route, route })).json().page;
      const url = ctx.base + "/" + created.id;
      const detail = (await request("GET", url)).json().page;
      const sourceUrl = ctx.base.replace(/interface\/pages$/, "sources");
      const description = "In Workspace members, Invite member opens the workspace invitation form.";
      for (const source of [
        { name: "Invite member documentation", visibility: "public", content: description },
        { name: "Invite member billing notes", visibility: "private", content: "In Billing, Invite member secretly deletes the entire workspace." },
      ]) {
        const createdSource = await request("POST", sourceUrl, { type: "manual", visibility: source.visibility,
          name: source.name, config: { title: source.name, content: source.content } });
        expect(createdSource.statusCode, createdSource.body).toBe(201);
        expect(await processKnowledgeJob(ctx.db, embedder, AbortSignal.timeout(4_000))).toBe(true);
      }
      expect((await request("PATCH", url, { version: 1, draft: { ...detail.draft, liveEnabled: true, elements: [invite, manual, unknown, hidden] } })).statusCode).toBe(200);
      expect((await request("POST", url + "/approve", { version: 2 })).statusCode).toBe(200);
      const activeBefore = (await request("GET", url)).json().page.active;
      ctx.generate.mockImplementation(async input => {
        const batch = JSON.parse(input.prompt);

        expect(batch.controls.map((control: { parent: string }) => control.parent)).toEqual(["Workspace members", "Billing"]);
        expect(input.prompt).not.toMatch(/secretly deletes|Private command/);
        const proof = batch.evidence.find((row: { text: string }) => row.text === description);
        expect(proof).toMatchObject({ controls: [1] });
        return { text: JSON.stringify({ suggestions: [
          { control: 1, evidence: proof.n, description, goals: ["Collaborate with a teammate", "Invite a colleague"] },
          { control: 2, evidence: proof.n, description: "Manage access destroys the workspace." },
          { control: 2, evidence: proof.n, description },
        ] }), provider: "mock", model: "fixture", usage: { promptTokens: 240, completionTokens: 70, totalTokens: 310 } };
      });
      embedding.mockClear();
      const response = await request("POST", url + "/enrich", { version: 3, ids: [invite.id, manual.id, unknown.id, hidden.id] });
      expect(response.statusCode, response.body).toBe(200);
      const result = response.json();
      expect(result.suggestions).toEqual([expect.objectContaining({ id: invite.id, description,
        semantic: expect.objectContaining({ evidence: expect.objectContaining({ kind: "documentation" }) }) }),
        expect.objectContaining({ id: unknown.id, description: expect.stringContaining("Billing"),
          semantic: expect.objectContaining({ evidence: { kind: "observed", id: unknown.id } }) })]);
      expect(result.uncertain).toEqual([]);
      expect(ctx.generate).toHaveBeenCalledTimes(1); // draft generation; no second verifier
      expect(embedding).toHaveBeenCalledTimes(3); // shared retrieval, uncovered Billing fallback, indexing
      expect(await ctx.db.select().from(interfaceEmbeddings)).toHaveLength(2);
      const unsaved = (await request("GET", url)).json().page;
      expect(unsaved.active).toEqual(activeBefore);
      expect(unsaved.draft.elements[0].description).toBe(invite.description);
      const repeated = await request("POST", url + "/enrich", { version: 3, ids: [invite.id, unknown.id] });
      expect(repeated.statusCode, repeated.body).toBe(200);
      expect(embedding).toHaveBeenCalledTimes(5); // shared + targeted lookup; unchanged semantic text reused the stored vector
      const saved = await request("PATCH", url, { version: 3, draft: { ...unsaved.draft, elements: [
        { ...invite, ...result.suggestions[0] }, manual, unknown, hidden,
      ] } });
      expect(saved.statusCode, saved.body).toBe(200);
      const draftOnly = (await request("GET", url)).json().page;
      expect(draftOnly.active).toEqual(activeBefore);
      expect(draftOnly.enrichmentCandidates).toEqual([unknown.id]);
      expect((await request("POST", url + "/approve", { version: 4 })).statusCode).toBe(200);
      const approved = await currentInterfacePage(ctx.db, ctx.scope, new URL(origin + route), false);
      expect(approved?.active.elements[0]).toMatchObject({ description });
      expect(approved?.active.elements[1].description).toBe(manual.description);
      if (!approved) throw new Error("Expected an approved interface");

      const signal = AbortSignal.timeout(5_000);
      const model = vi.fn(async (input: Parameters<NonNullable<import("../src/lib/ai/providers/types.js").AiProvider["agentTurn"]>>[0]) => {
        const first = geoTranscript(input).currentPage?.controls[0];
        expect(first?.label).toBe("Invite member");
        return geoTurn([fact(description, first!.evidence)], [], interactive("highlight_element", first!.ref));
      });
      const base = { page: { ...approved, definition: approved.active }, db: ctx.db, scope: ctx.scope,
        config: geoAgentConfig.parse({ schemaVersion: 1, appearance: {} }), history: [],
        access: { permitted: true, canStart: true }, screen: { consent: false, available: true, current: async () => false },
        signal, onDelta() {}, provider: { name: "mock" as const, model: "fixture", generate: ctx.generate, agentTurn: model } };
      const ask = (question: string, vectors: KnowledgeEmbedder | null) => answerFromKnowledge({ ...base, question, embedder: vectors });
      const direct = await ask("Where is Invite member?", embedder);
      expect(direct.reasoning).toMatchObject({ providerCalls: 1, embeddingCalls: 0 });
      const translated = await ask("Quiero añadir un colaborador", embedder);
      expect(translated.reasoning).toMatchObject({ providerCalls: 1, embeddingCalls: 1 });
      const indirect = await ask("Help me collaborate with a teammate", null);
      expect(indirect.reasoning).toMatchObject({ providerCalls: 1, embeddingCalls: 0 });
      expect([direct.highlight, translated.highlight, indirect.highlight]).toEqual([invite.id, invite.id, invite.id]);

      const tools = agentTools({ ...base, embedder, question: "Quiero añadir un colaborador" }, signal);
      const resultFromTool = await tools.execute(geoTool("search_interface", { kind: "element", query: "Quiero añadir un colaborador" }));
      expect(resultFromTool).toMatchObject({ items: [expect.objectContaining({ label: "Invite member", parent: "Workspace members" })] });
      expect((await request("POST", url + "/enrich", { version: 3, ids: [invite.id] })).statusCode).toBe(409);
      const scan = await request("POST", url + "/scan");
      expect(scan.statusCode, scan.body).toBe(201);
      const token = new URL(scan.json().launchUrl).searchParams.get("movcues_editor_token");
      const exchange = await ctx.app.inject({ method: "POST", url: "/public/interface-editor/exchange",
        headers: { origin }, payload: { token } });
      const rescanned = await ctx.app.inject({ method: "POST", url: "/public/interface-editor/draft",
        headers: { origin, authorization: `Bearer ${exchange.json().token}` },
        payload: { version: 5, elements: [{ ...button, label: invite.label, selectors: invite.selectors, parentLabel: "People" }] } });
      expect(rescanned.statusCode, rescanned.body).toBe(200);
      expect(rescanned.json().differences.changed).toBe(1);
      const stale = (await request("GET", url)).json().page;
      expect(stale.draft.elements[0]).toMatchObject({ description, readable: false });
      expect(stale.active.elements[0]).toMatchObject({ description, readable: true });
      const reviewed = await request("PATCH", url, { version: 6, draft: {
        ...stale.draft, elements: stale.draft.elements.map((element: { id: string }) =>
          element.id === invite.id ? { ...element, readable: true } : element),
      } });
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      expect(reviewed.json().page.enrichmentCandidates).toContain(invite.id);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });

  it("treats a route as scoped structural data and refuses claims about unobserved states", () => {
    expect(matchInterfaceRoute("/projects/:projectId", "/projects/1234")).toBe(true);
    expect(matchInterfaceRoute("/projects/:projectId", "/projects/jane%40example.test")).toBe(false);
    expect(matchInterfaceRoute("/projects/:projectId", "/projects/sub/123")).toBe(false);
    expect(observationInput.safeParse({ schemaVersion: 1, page: "/projects/:projectId", revision: randomUUID(), capturedAt: Date.now(), ticket: randomUUID(),
      elements: [{ id: randomUUID(), label: "private name", enabled: true }] }).success).toBe(false);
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
      const locationTask = target.json().locationTask;
      expect(locationTask).toMatchObject({ id: expect.any(String), revision: 2 });
      const located = await call("POST", path + "/task", { event: "located", taskId: locationTask.id, revision: locationTask.revision, actionId: action.actionId });
      expect(located.json()).toMatchObject({ status: "completed", revision: 3 });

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
      const second = await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers,
        payload: { name: "Second page", url: origin + "/other", route: "/other" } });
      expect(second.statusCode, second.body).toBe(201);
      const secondUrl = `${ctx.base}/${second.json().page.id}`;
      const secondDraft = (await ctx.app.inject({ url: secondUrl, headers: ctx.headers })).json().page.draft;
      expect((await ctx.app.inject({ method: "PATCH", url: secondUrl, headers: ctx.headers,
        payload: { version: 1, draft: { ...secondDraft, liveEnabled: true, elements: [] } } })).statusCode).toBe(200);
      const secondPublished = await ctx.app.inject({ method: "POST", url: secondUrl + "/approve", headers: ctx.headers, payload: { version: 2 } });
      expect(secondPublished.statusCode, secondPublished.body).toBe(200);
      const otherRevision = secondPublished.json().page.revision;
      const legacy = (await call("POST", cap, { revision })).json().consent;
      expect((await call("POST", cap + "/ticket", { consent: legacy, requestId: randomUUID() }, origin + "/other")).statusCode).toBe(403);
      expect((await call("GET", path, undefined, origin + "/other")).json().screenConsent).toBeNull();
      const siteGrant = (await call("POST", cap, { revision, scope: "site" })).json();
      const siteRequest = randomUUID();
      const siteTicket = (await getTicket(siteGrant.consent, siteRequest)).json();
      expect(await ask(siteRequest, { ...snapshot, ticket: siteTicket.ticket, elements: [{ id: siteTicket.policy.elements[0].id, expanded: true }] })).toBe("“Project filter” appears open.");
      const restored = await call("GET", path, undefined, origin + "/other");
      expect(restored.json()).toMatchObject({ screen: { page: "/other", revision: otherRevision }, screenConsent: siteGrant });
      const otherTicket = await call("POST", cap + "/ticket", { consent: siteGrant.consent, requestId: randomUUID() }, origin + "/other");
      expect(otherTicket.statusCode, otherTicket.body).toBe(200);
      expect(otherTicket.json().policy).toMatchObject({ page: "/other", revision: otherRevision });
      expect((await call("POST", cap + "/ticket", { consent: siteGrant.consent, requestId: randomUUID() }, origin + "/unregistered")).statusCode).toBe(403);
      const otherVisitor = await ctx.app.inject({ method: "POST", url: publicApi + "/session", headers: { origin }, payload: { url: dynamic } });
      expect(otherVisitor.statusCode).toBe(200);
      expect((await ctx.app.inject({ method: "POST", url: publicApi + cap + "/ticket" + query(origin + "/other"),
        headers: { origin, authorization: `Bearer ${otherVisitor.json().token}` },
        payload: { consent: siteGrant.consent, requestId: randomUUID() } })).statusCode).toBe(404);
      expect((await call("DELETE", cap, { consent: siteGrant.consent }, origin + "/other")).statusCode).toBe(204);
      expect((await getTicket(siteGrant.consent, randomUUID())).statusCode).toBe(403);
      expect((await call("GET", path, undefined, origin + "/other")).json().screenConsent).toBeNull();
      const expiring = (await call("POST", cap, { revision, scope: "site" })).json();
      const conversationRow = await ctx.db.query.geoAgentConversations.findFirst({ where: eq(geoAgentConversations.id, conversation) });
      expect(conversationRow?.screenAccess?.consent).toBe(expiring.consent);
      await ctx.db.update(geoAgentConversations).set({ screenAccess: { ...conversationRow!.screenAccess!, expiresAt: Date.now() - 1 } })
        .where(eq(geoAgentConversations.id, conversation));
      expect((await getTicket(expiring.consent, randomUUID())).statusCode).toBe(403);
      expect((await call("GET", path, undefined, origin + "/other")).json().screenConsent).toBeNull();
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

describe("adaptive guidance", () => {
  it("retrieves approved docs despite a missing route and revalidates the task on every request", async () => {
    const ctx = await setup();
    try {
      const admin = `/orgs/${ctx.owner.org.id}/sites/${ctx.site.id}`;
      const createPage = async (name: string, route: string, destination?: string) => {
        const registered = await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers, payload: { name, route, url: origin + route } });
        expect(registered.statusCode, registered.body).toBe(201);
        const url = `${ctx.base}/${registered.json().page.id}`;
        const liveEnabled = route === "/account-options";
        if (destination) {
          const { page } = (await ctx.app.inject({ url, headers: ctx.headers })).json();
          const edited = await ctx.app.inject({ method: "PATCH", url, headers: ctx.headers, payload: { version: 1, draft: { ...page.draft, liveEnabled, elements: [{
            id: randomUUID(), role: "link", category: "Navigation", label: "Security shortcut", readable: true,
            description: "", selectors: [], destination,
          }] } } });
          expect(edited.statusCode, edited.body).toBe(200);
        }
        const approved = await ctx.app.inject({ method: "POST", url: url + "/approve", headers: ctx.headers, payload: { version: destination ? 2 : 1 } });
        expect(approved.statusCode, approved.body).toBe(200);
        return approved.json().page.revision;
      };
      await createPage("Dashboard", "/dashboard");
      await createPage("Two-factor authentication", "/security");
      const startRevision = await createPage("Account options", "/account-options", "/security");
      await createPage("Workspace tools", "/workspace-tools", "/security");
      const source = await ctx.app.inject({ method: "POST", url: admin + "/knowledge/sources", headers: ctx.headers, payload: {
        type: "manual", visibility: "public", name: "Two-factor authentication", config: {
          title: "Two-factor authentication", content: "1. Open Settings.\n2. Select Security.\n3. Find Two-factor authentication.",
        },
      } });
      expect(source.statusCode, source.body).toBe(201);
      await processKnowledgeJob(ctx.db, null, new AbortController().signal);
      const created = await ctx.app.inject({ method: "POST", url: admin + "/experiences", headers: ctx.headers,
        payload: { kind: "widget", widgetType: "geo_agent", name: "Adaptive Geo", builderMode: "geo_agent" } });
      expect(created.statusCode, created.body).toBe(201);
      const widget = created.json();
      const draft = (await ctx.app.inject({ url: `${admin}/experiences/${widget.id}`, headers: ctx.headers })).json().draftVersion;
      const changed = await ctx.app.inject({ method: "PATCH", url: `${admin}/experiences/${widget.id}`, headers: ctx.headers,
        payload: { revision: draft.revision, definition: { ...draft.definition, geoAgent: { ...draft.definition.geoAgent, sourceIds: [source.json().source.id] } } } });
      expect(changed.statusCode, changed.body).toBe(200);
      const revision = changed.json().draftVersion.revision;
      const published = await ctx.app.inject({ method: "POST", url: `${admin}/experiences/${widget.id}/publish`, headers: ctx.headers,
        payload: { draftVersionId: draft.id, revision } });
      expect(published.statusCode, published.body).toBe(200);
      const base = `/public/sites/${ctx.site.siteId}/geo-agent/${widget.id}`;
      const session = (await ctx.app.inject({ method: "POST", url: base + "/session", headers: { origin }, payload: { url: origin + "/dashboard" } })).json();
      const headers = { origin, authorization: "Bearer " + session.token };
      const request = (path: string, payload?: object, route = "/dashboard") =>
        ctx.app.inject({ method: "POST", url: base + path + "?url=" + encodeURIComponent(origin + route), headers, payload });
      const { conversationId } = (await request("/conversations")).json();
      const path = `/conversations/${conversationId}`;
      const information = await request(path + "/messages", { question: "Where can I configure two-factor authentication?", requestId: randomUUID() });
      const informationAnswer = JSON.parse(information.body.trim().split("\n").at(-1)!).result;
      expect(informationAnswer.message).toContain("Select Security.");
      expect(informationAnswer.actions).toEqual([]);
      expect((await ctx.db.query.geoAgentConversations.findFirst()).adaptiveTask).toBeNull();
      const response = await request(path + "/messages", { question: "Help me configure two-factor authentication", requestId: randomUUID() });
      const answer = JSON.parse(response.body.trim().split("\n").at(-1)!).result;
      expect(answer.message).toContain("Select Security.");
      expect(answer.citations).toHaveLength(1);
      const [offer] = answer.actions;
      expect(offer).toMatchObject({ type: "start_task", label: "Guide me through this" });
      const send = (event: string, revision?: number, route?: string) => request(path + "/task", { event, taskId: offer.actionId, revision }, route);
      expect((await send("arrive", 1)).statusCode).toBe(409);
      const accepted = await send("accept");
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toMatchObject({ status: "guiding", instruction: "Open Settings.", revision: 2 });
      const replay = await send("accept");
      expect(replay.json()).toMatchObject({ revision: 2, step: 1 });
      const arrived = await send("arrive", 2, "/unregistered");
      expect(arrived.json()).toMatchObject({ step: 1, instruction: "Open Settings." });
      expect(arrived.json()).not.toHaveProperty("highlight");
      const next = await send("continue", 2, "/unregistered");
      expect(next.json()).toMatchObject({ step: 2, instruction: "Select Security.", revision: 3 });
      expect((await send("continue", 2, "/unregistered")).statusCode).toBe(409);
      await ctx.db.update(knowledgeSources).set({ enabled: false }).where(eq(knowledgeSources.id, source.json().source.id));
      const blocked = await send("arrive", 3, "/security");
      expect(blocked.json()).toMatchObject({ status: "blocked", reason: "The approved procedure is no longer available." });
      const cancelled = await send("cancel", 2);
      expect(cancelled.statusCode, cancelled.body).toBe(200);
      expect(cancelled.json()).toMatchObject({ status: "cancelled", revision: blocked.json().revision + 1 });
      expect((await send("cancel", 2)).json()).toMatchObject({ status: "cancelled", revision: cancelled.json().revision });
      const routeAnswer = await request(path + "/messages", { question: "Guide me to Two-factor authentication", requestId: randomUUID() }, "/account-options");
      const routeResult = JSON.parse(routeAnswer.body.trim().split("\n").at(-1)!).result;
      expect(routeResult.requiresScreen).toBe(true);
      const [routeOffer] = routeResult.actions;
      expect(routeOffer).toMatchObject({ type: "start_task" });
      expect((await send("cancel", 2)).statusCode).toBe(404);
      const routeEvent = (event: string, route: string, revision?: number) =>
        request(path + "/task", { event, taskId: routeOffer.actionId, revision }, route);
      expect((await routeEvent("accept", "/workspace-tools")).json()).toMatchObject({ error: "task_route_changed" });
      expect((await routeEvent("accept", "/account-options")).json()).toMatchObject({ error: "screen_unavailable" });
      const consent = await request(path + "/screen-access", { revision: startRevision }, "/account-options");
      expect(consent.statusCode, consent.body).toBe(200);
      const routeAccepted = await routeEvent("accept", "/account-options");
      expect(routeAccepted.json()).toMatchObject({ status: "guiding", revision: 2, step: 1 });
      const samePage = await routeEvent("continue", "/account-options", 2);
      expect(samePage.json()).toMatchObject({ status: "guiding", revision: 2, step: 1 });
      const replanned = await routeEvent("arrive", "/workspace-tools", 2);
      expect(replanned.json()).toMatchObject({ status: "guiding", revision: 3, reason: "Route updated for your current page." });
      const staleArrival = await routeEvent("arrive", "/security", 2);
      expect(staleArrival.json()).toMatchObject({ status: "guiding", revision: 3, refreshRequired: true });
      const synced = await routeEvent("sync", "/security", 2);
      expect(synced.json()).toMatchObject({ status: "guiding", revision: 3 });
      const completed = await routeEvent("arrive", "/security", 3);
      expect(completed.json()).toMatchObject({ status: "completed", instruction: "You reached the requested page." });
      expect(ctx.generate).not.toHaveBeenCalled();
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });
});

describe("unified objective guidance", () => {
  it.each(["incremental", "planned", "repeat", "model_failure", "revoke"] as const)("preserves objective and verifies transitions: %s", async scenario => {
    const planned = scenario === "planned";
    let revokeAccess: (() => Promise<void>) | undefined;
    const question = "Help me select a trigger for task completion";
    const agentTurn = vi.fn<typeof scriptedGeoTurn>(async input => {
      const { currentPage, get } = geoTranscript(input);
      const initial = JSON.parse((input.messages[0] as { text: string }).text);
      const selector = currentPage?.controls.find(control => control.label === "Select a trigger");
      const option = currentPage?.controls.find(control => control.label === "Task completed");
      expect(initial.question).toBe(question);
      const offer = (target: string, completion?: "selected") => geoTurn([{ kind: "transition", text: "I can guide you." }], [],
        { kind: "interactive", intent: "guide_workflow", action: { type: "start_task", target, ...(completion && { completion }) } });
      if (initial.continuation) {
        expect(initial.continuation.attemptedSteps).toEqual([expect.stringContaining("Select a trigger")]);
        expect(initial.history).toEqual([]);
        expect(option?.live).toBeDefined();
        if (scenario === "repeat") return offer(selector!.ref);
        if (scenario === "model_failure") throw new Error("Fixture provider failure");
        if (scenario === "revoke") await revokeAccess?.();
        return offer(option!.ref, "selected");
      }
      if (!planned) return offer(selector!.ref);
      const plan = get("plan_workflow");
      if (plan?.verifiedPlan) return offer(plan.verifiedPlan);
      return geoTurn([], [geoTool("plan_workflow", { steps: [{ element: selector!.ref, reveal: option!.ref }, { element: option!.ref, selected: true }] })]);
    });
    const ctx = await setup(null, agentTurn);
    try {
      const route = "/automation";
      const admin = `/orgs/${ctx.owner.org.id}/sites/${ctx.site.id}`;
      const registered = await ctx.app.inject({ method: "POST", url: ctx.base, headers: ctx.headers, payload: { name: "Automation", route, url: origin + route } });
      expect(registered.statusCode, registered.body).toBe(201);
      const pageUrl = ctx.base + "/" + registered.json().page.id;
      const page = (await ctx.app.inject({ url: pageUrl, headers: ctx.headers })).json().page;
      const controls = [
        { ...button, id: randomUUID(), label: "Select a trigger", role: "combobox", description: "Opens Task created and Task completed.", readable: true, selectors: ['[data-testid="trigger-selector"]'] },
        { ...button, id: randomUUID(), label: "Task completed", role: "option", description: "Selects the task completion trigger.", readable: true, selectors: ['[data-testid="task-completed"]'] },
        { ...button, id: randomUUID(), label: "Task created", role: "option", description: "Selects the task creation trigger.", readable: true, selectors: ['[data-testid="task-created"]'] },
      ];
      const edited = await ctx.app.inject({ method: "PATCH", url: pageUrl, headers: ctx.headers, payload: { version: 1, draft: { ...page.draft, liveEnabled: true, elements: controls } } });
      expect(edited.statusCode, edited.body).toBe(200);
      const approved = await ctx.app.inject({ method: "POST", url: pageUrl + "/approve", headers: ctx.headers, payload: { version: 2 } });
      expect(approved.statusCode, approved.body).toBe(200);
      const revision = approved.json().page.revision;
      const created = await ctx.app.inject({ method: "POST", url: admin + "/experiences", headers: ctx.headers, payload: { kind: "widget", widgetType: "geo_agent", name: "Geo", builderMode: "geo_agent" } });
      expect(created.statusCode, created.body).toBe(201);
      const widget = created.json();
      const published = await ctx.app.inject({ method: "POST", url: `${admin}/experiences/${widget.id}/publish`, headers: ctx.headers,
        payload: { draftVersionId: widget.draftVersion.id, revision: widget.draftVersion.revision } });
      expect(published.statusCode, published.body).toBe(200);
      const base = `/public/sites/${ctx.site.siteId}/geo-agent/${widget.id}`;
      const session = (await ctx.app.inject({ method: "POST", url: base + "/session", headers: { origin }, payload: { url: origin + route } })).json();
      const headers = { origin, authorization: "Bearer " + session.token };
      const request = (path: string, payload?: object) => ctx.app.inject({ method: "POST", url: base + path + "?url=" + encodeURIComponent(origin + route), headers, payload });
      const { conversationId } = (await request("/conversations")).json();
      const path = `/conversations/${conversationId}`;
      const initial = await request(path + "/messages", { question, requestId: randomUUID() });
      expect(initial.statusCode, initial.body).toBe(200);
      const [offer] = JSON.parse(initial.body.trim().split("\n").at(-1)!).result.actions;
      expect(offer).toMatchObject({ type: "start_task" });
      const initialCalls = agentTurn.mock.calls.length;
      expect(initialCalls).toBe(planned ? 2 : 1);
      expect((await request(path + "/task", { event: "accept", taskId: offer.actionId })).statusCode).toBe(403);
      const { consent } = (await request(path + "/screen-access", { revision, scope: "site" })).json();
      revokeAccess = async () => {
        const response = await ctx.app.inject({ method: "DELETE", url: base + path + "/screen-access?url=" + encodeURIComponent(origin + route), headers, payload: { consent } });
        expect(response.statusCode).toBe(204);
      };
      const accepted = await request(path + "/task", { event: "accept", taskId: offer.actionId });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const first = accepted.json();
      const grant = await request(path + "/highlight", { actionId: first.highlight.actionId, consent });
      expect(grant.json()).toMatchObject({ target: { label: "Select a trigger" }, observeAfterClick: true });
      const observe = async (state: typeof first, selected: string | undefined) => {
        const requestId = randomUUID();
        const ticket = await request(path + "/screen-access/ticket", { consent, requestId });
        expect(ticket.statusCode, ticket.body).toBe(200);
        const { ticket: key, policy } = ticket.json();
        return request(path + "/task", { event: "observe", taskId: state.id, revision: state.revision, actionId: state.highlight.actionId, requestId,
          screen: { schemaVersion: 1, ticket: key, page: policy.page, revision, capturedAt: Date.now(), elements: policy.elements.map((item: { id: string; label: string }) => ({
            id: item.id, ...(item.label !== "Select a trigger" && { selected: item.label === selected }),
          })) } });
      };
      const advanced = await observe(first, undefined);
      expect(advanced.statusCode, advanced.body).toBe(200);
      const second = advanced.json();
      if (["repeat", "model_failure", "revoke"].includes(scenario)) {
        expect(second).toMatchObject({ id: first.id, status: "blocked" });
        expect(second).not.toHaveProperty("highlight");
        expect(agentTurn.mock.calls.length).toBe(2);
        const stored = await ctx.db.query.geoAgentConversations.findFirst({ where: eq(geoAgentConversations.id, conversationId) });
        expect(stored?.adaptiveTask).toMatchObject({ id: first.id, goal: question, status: "blocked", extension: { attempts: 1 } });
        expect(stored?.adaptiveTask?.extension?.pending).toBeUndefined();
        if (scenario === "repeat") {
          let state = second;
          for (let attempt = 2; attempt <= 3; attempt++) {
            const resumed = await request(path + "/task", { event: "resume", taskId: state.id, revision: state.revision });
            expect(resumed.json()).toMatchObject({ needsObservation: true });
            const requestId = randomUUID();
            const { ticket, policy } = (await request(path + "/screen-access/ticket", { consent, requestId })).json();
            const extension = await request(path + "/task", { event: "extend", taskId: state.id, revision: resumed.json().revision, requestId,
              screen: { schemaVersion: 1, ticket, page: policy.page, revision, capturedAt: Date.now(), elements: policy.elements.map((item: { id: string }) => ({ id: item.id })) } });
            expect(extension.json()).toMatchObject({ id: first.id, status: "blocked" });
            state = extension.json();
          }
          const bounded = await request(path + "/task", { event: "resume", taskId: state.id, revision: state.revision });
          expect(bounded.json()).toMatchObject({ status: "blocked", reason: "Geo reached the bounded workflow planning limit." });
          expect(agentTurn.mock.calls.length).toBe(4);
        }
        return;
      }
      expect(second).toMatchObject({ id: first.id, step: 2, status: "guiding", instruction: expect.stringContaining("Task completed") });
      expect(agentTurn.mock.calls.length).toBe(planned ? initialCalls : initialCalls + 1);
      const calls = agentTurn.mock.calls.length;
      const secondGrant = await request(path + "/highlight", { actionId: second.highlight.actionId, consent });
      expect(secondGrant.json()).toMatchObject({ target: { label: "Task completed" }, transition: { target: { label: "Task completed" }, selected: true } });
      const wrong = await observe(second, "Task created");
      expect(wrong.json()).toMatchObject({ status: "guiding", step: 2, revision: second.revision });
      const manual = await request(path + "/task", { event: "continue", taskId: second.id, revision: second.revision });
      expect(manual.json()).toMatchObject({ status: "guiding", step: 2, revision: second.revision });
      const finished = await observe(second, "Task completed");
      expect(finished.json()).toMatchObject({ id: first.id, status: "completed" });
      expect(agentTurn.mock.calls.length).toBe(calls);
      const stored = await ctx.db.query.geoAgentConversations.findFirst({ where: eq(geoAgentConversations.id, conversationId) });
      expect(stored?.adaptiveTask).toMatchObject({ id: first.id, goal: question, status: "completed", plan: { steps: [{ control: controls[0].id }, { control: controls[1].id }] } });
      expect(agentTurn.mock.calls.length).toBe(2);
    } finally { await ctx.app.close(); ctx.cleanup(); }
  });
});
