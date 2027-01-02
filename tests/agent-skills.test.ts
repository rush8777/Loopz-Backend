import { env } from "../src/config.js";
import { operationFor } from "../src/lib/skills/execution.js";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InjectOptions } from "fastify";
import { agentSkills, guideCaptureCheckpoints, interfacePages, knowledgeDocuments, geoAgentConversations, geoAgentTurns, trackedUserProperties, trackedUsers } from "../src/db/schema.js";
import type { AiProvider } from "../src/lib/ai/providers/types.js";
import type { KnowledgeEmbedder } from "../src/lib/knowledge/embeddings.js";
import { agentTools } from "../src/lib/geoAgent/agent/tools.js";
import { geoAgentConfig } from "../src/lib/geoAgent/config.js";
import { processSkillIndex } from "../src/lib/skills/registry.js";
import { processKnowledgeJob } from "../src/lib/knowledge/jobs.js";
import { retrieveSkills } from "../src/lib/skills/retrieval.js";
import { scriptedGeoTurn } from "./fixtures/geo-model.js";
import { createTestApp, signup } from "./helpers.js";

const origin = "https://example.test";
const signal = new AbortController().signal;
const metadata = {
  name: "Create an invoice", description: "Create and save an invoice in Billing.",
  intentExamples: ["How do I create an invoice?", "I need to bill a customer"], keywords: ["invoice", "billing"], preconditions: [],
};
const embedding: KnowledgeEmbedder = { key: "mock:2", dimensions: 2, embed: async () => ({ vectors: [[1, 0]], tokens: 12 }) };

describe("Agent skills", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let orgId: string;
  let siteId: string;
  let publicId: string;
  let headers: { authorization: string };
  const generate = vi.fn<AiProvider["generate"]>();
  const agentTurn = vi.fn(scriptedGeoTurn);

  beforeEach(async () => {
    generate.mockReset();
    agentTurn.mockClear();
    ctx = await createTestApp({ aiProvider: { name: "mock", model: "suggest", generate, agentTurn }, knowledgeEmbedder: null });
    const owner = await signup(ctx.app);
    orgId = owner.org.id;
    headers = { authorization: `Bearer ${owner.accessToken}` };
    const site = await ctx.app.inject({ method: "POST", url: `/orgs/${orgId}/sites`, headers, payload: { name: "Billing", domain: origin } });
    expect(site.statusCode, site.body).toBe(201);
    ({ id: siteId, siteId: publicId } = site.json());
  });
  afterEach(async () => { await ctx.app.close(); ctx.cleanup(); });

  const base = () => `/orgs/${orgId}/sites/${siteId}`;
  const send = (method: InjectOptions["method"], path: string, payload?: object) =>
    ctx.app.inject({ method, url: base() + path, headers, payload });
  async function guide() {
    const result = await send("POST", "/experiences", {
      kind: "guide", guidePattern: "modal", builderMode: "onsite", name: metadata.name, buildUrl: origin + "/billing", template: "blank", useBuildPageAsTarget: false,
    });
    expect(result.statusCode, result.body).toBe(201);
    return result.json();
  }
  async function publish(id: string, skill?: { enabled: boolean; metadata?: object }) {
    const current = (await send("GET", `/experiences/${id}`)).json().draftVersion;
    return send("POST", `/experiences/${id}/publish`, { draftVersionId: current.id, revision: current.revision, ...(skill ? { skill } : {}) });
  }
  async function list() {
    const response = await send("GET", "/agent-skills");
    expect(response.statusCode, response.body).toBe(200);
    return response.json().skills;
  }

  it("generates private drafts, clarifies missing details and rejects invented references", async () => {
    const usage = { promptTokens: 240, completionTokens: 105, totalTokens: 345 };
    const response = (value: object) => ({ text: JSON.stringify(value), provider: "mock", model: "suggest", usage });
    const draft = { kind: "draft", metadata: { name: metadata.name, description: metadata.description,
      intentExamples: metadata.intentExamples, keywords: metadata.keywords }, instructions: "Open Billing.",
      expectedOutcome: "Billing is visible.", inputs: [], handoff: [], controls: [] };
    const input = { objective: "Help people use invoices", mode: "guide" };
    const endpoint = "/agent-skills/workflows/generate";
    generate.mockResolvedValueOnce(response({ kind: "clarification", question: "Which invoice task?" }))
      .mockResolvedValueOnce(response(draft)).mockResolvedValueOnce(response({ ...draft, controls: [99] }));
    expect((await send("POST", endpoint, input)).json()).toMatchObject({ question: "Which invoice task?" });
    const generated = await send("POST", endpoint, { ...input, answer: "View open invoices" });
    expect(generated.statusCode, generated.body).toBe(200);
    expect(generated.json()).toMatchObject({
      draft: { mode: "guide", metadata: { name: metadata.name }, scope: [] },
      metrics: { modelCalls: 1, inputTokens: 240, outputTokens: 105, embeddingTokens: 0 },
    });
    expect((await send("POST", endpoint, input)).statusCode).toBe(422);
    expect(await list()).toEqual([]);
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it("uses a selected public article and refuses a private article before generation", async () => {
    for (const visibility of ["public", "private"]) {
      const name = visibility === "public" ? "Filter invoices" : "Internal finance notes";
      const source = await send("POST", "/knowledge/sources", { type: "manual", name, visibility,
        config: { title: name, content: visibility === "public"
          ? "Open Billing and choose the Outstanding invoice filter to view invoices due for payment."
          : "Internal adjustments are reviewed by the Finance team before a weekly settlement." } });
      expect(source.statusCode, source.body).toBe(201);
      expect(await processKnowledgeJob(ctx.db, null, signal)).toBe(true);
    }
    const documents = await ctx.db.select({ id: knowledgeDocuments.id, title: knowledgeDocuments.title }).from(knowledgeDocuments);
    const endpoint = "/agent-skills/workflows/generate";
    const input = { objective: "Help visitors filter invoices that are outstanding", mode: "guide" };
    const privateArticle = documents.find(document => document.title === "Internal finance notes");
    const publicArticle = documents.find(document => document.title === "Filter invoices");
    expect(privateArticle).toBeDefined();
    expect(publicArticle).toBeDefined();
    expect((await send("POST", endpoint, { ...input, documentId: privateArticle!.id })).statusCode).toBe(404);
    expect(generate).not.toHaveBeenCalled();
    generate.mockImplementationOnce(async ({ prompt }) => {
      expect(JSON.parse(prompt).knowledge).toEqual([expect.objectContaining({ title: "Filter invoices", excerpt: expect.stringMatching(/Outstanding invoice filter/) })]);
      return { text: JSON.stringify({ kind: "clarification", question: "Which account?" }),
        provider: "mock", model: "fixture", usage: { promptTokens: 155, completionTokens: 16, totalTokens: 171 } };
    });
    expect((await send("POST", endpoint, { ...input, documentId: publicArticle!.id })).json()).toMatchObject({ question: "Which account?" });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("uses cross-page capture checkpoints and leaves unresolved, consequential and input controls unapproved", async () => {
    const previousCapture = env.GUIDE_CAPTURE_ENABLED;
    const previousExecution = env.GEO_EXECUTION_ENABLED;
    const previousSites = env.GEO_EXECUTION_SITE_IDS;
    env.GUIDE_CAPTURE_ENABLED = true;
    env.GEO_EXECUTION_ENABLED = true;
    env.GEO_EXECUTION_SITE_IDS = [siteId];
    try {
      const recording = await guide();
      const controls = [
        { id: randomUUID(), label: "Invoice filter", role: "button", selectors: ['[data-testid="filter"]'], description: "Opens the invoice filter." },
        { id: randomUUID(), label: "Quantity", role: "textbox", selectors: ['[data-testid="quantity"]'], description: "Quantity for the current item." },
        { id: randomUUID(), label: "Submit order", role: "button", selectors: ['[data-testid="submit"]'], description: "Submits and places the purchase order." },
      ];
      for (const [page, elements] of [["/billing", controls.slice(0, 1)], ["/details", controls.slice(1)]] as const) {
        const registration = await send("POST", "/knowledge/interface/pages", { name: page, route: page, url: origin + page });
        expect(registration.statusCode, registration.body).toBe(201);
        const path = "/knowledge/interface/pages/" + registration.json().page.id;
        const existing = (await send("GET", path)).json().page;
        const edit = await send("PATCH", path, { version: existing.version, draft: {
          ...existing.draft, liveEnabled: true, elements: elements.map(control => ({ ...control, category: "Controls", readable: true })),
        } });
        expect(edit.statusCode, edit.body).toBe(200);
        expect((await send("POST", path + "/approve", { version: edit.json().page.version })).statusCode).toBe(200);
      }
      const controlsRecorded = [...controls, { label: "Unknown control", role: "button", selectors: ['[data-testid="unknown"]'] }];
      const targets = controlsRecorded.map((control, index) => ({ id: `step-${index}`, target: {
        primarySelector: control.selectors[0], fallbackSelectors: [], label: control.label, role: control.role,
        tagName: control.role === "textbox" ? "input" : "button", reliability: "reliable",
        targetContext: { pagePath: index === 0 ? "/billing" : "/details" },
      } }));
      await ctx.db.insert(guideCaptureCheckpoints).values({ experienceId: recording.id, revision: 3, recordingPurpose: "skill_demonstration", finished: false,
        checkpoint: { mode: "select", targets, observations: [{ sequence: 1, type: "route", from: "/billing", to: "/details" }] } });
      const root = "/agent-skills/workflows";
      expect((await send("GET", root + "/recordings/" + recording.id)).json()).toEqual({ revision: 3, targets: 4, finished: false });
      const input = { objective: "Filter invoices and prepare the required quantity for review", captureId: recording.id, captureRevision: 3 };
      expect((await send("POST", root + "/generate", { ...input, mode: "guide" })).statusCode).toBe(409);
      await ctx.db.update(guideCaptureCheckpoints).set({ recordingPurpose: "guide", finished: true }).where(eq(guideCaptureCheckpoints.experienceId, recording.id));
      expect((await send("GET", root + "/recordings/" + recording.id)).statusCode).toBe(404);
      expect((await send("POST", root + "/generate", { ...input, mode: "guide" })).statusCode).toBe(409);
      await ctx.db.update(guideCaptureCheckpoints).set({ recordingPurpose: "skill_demonstration" }).where(eq(guideCaptureCheckpoints.experienceId, recording.id));
      expect((await send("GET", root + "/recordings/" + recording.id)).json()).toEqual({ revision: 3, targets: 4, finished: true });
      expect((await send("POST", root + "/generate", { ...input, mode: "guide", captureRevision: 2 })).statusCode).toBe(409);
      generate.mockImplementation(async ({ prompt }) => {
        const observed = JSON.parse(prompt);
        expect(observed.observations).toMatchObject([{ type: "route", from: "/billing", to: "/details" }]);
        expect(observed.controls.map((control: { label: string }) => control.label)).toEqual(controls.map(control => control.label));
        expect(prompt).not.toContain("data-testid");
        return { text: JSON.stringify({ kind: "draft", metadata: { name: "Prepare invoice", description: "Prepare visible invoice fields",
          intentExamples: ["Prepare an invoice"], keywords: ["invoice"] }, instructions: "Open Invoice filter, then ask the visitor for a quantity.",
          expectedOutcome: "Invoice details are ready for review.", inputs: ["Quantity"], handoff: ["The visitor reviews the quantity."], controls: [0] }),
        provider: "mock", model: "suggest", usage: { promptTokens: 300, completionTokens: 110, totalTokens: 410 } };
      });
      const guided = await send("POST", root + "/generate", { ...input, mode: "guide" });
      expect(guided.statusCode, guided.body).toBe(200);
      expect(guided.json()).toMatchObject({ draft: { mode: "guide", pages: ["/billing", "/details"], scope: [] } });
      const execute = await send("POST", root + "/generate", { ...input, mode: "execute" });
      expect(execute.statusCode, execute.body).toBe(200);
      const { draft, proposals } = execute.json();
      const [reviewPage] = await ctx.db.select().from(interfacePages).where(eq(interfacePages.route, "/details"));
      expect(reviewPage.active?.elements.map(element => element.id)).toEqual(controls.slice(1).map(control => control.id));
      const added = reviewPage.draft.elements.filter(element => element.label === "Unknown control");
      expect(added).toEqual([expect.objectContaining({ readable: false, description: "", selectors: ['[data-testid="unknown"]'] })]);
      expect(proposals).toContainEqual(expect.objectContaining({ targetId: added[0].id, status: "unavailable", issue: expect.stringContaining("Interface Knowledge") }));
      expect(draft.scope).toEqual([
        { page: "/billing", targetId: controls[0].id, operation: "click", allowedValues: [], interfaceRevision: expect.any(String) },
        { page: "/details", targetId: controls[1].id, operation: "type", allowedValues: [], valuePolicy: "visitor_text", inputName: "Quantity", interfaceRevision: expect.any(String) },
      ]);
      expect(draft.evidence.recording).toEqual({ id: recording.id, revision: 3, targets: 4 });
      expect(proposals).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: "Unknown control", issue: expect.stringMatching(/could not be matched/) }),
        expect.objectContaining({ label: "Quantity", issue: expect.stringMatching(/Review the input policy/) }),
        expect.objectContaining({ label: "Submit order", issue: expect.stringMatching(/unavailable/) }),
      ]));
      const { id } = (await send("POST", root, draft)).json();
      const [created] = await list();
      expect(created.draft.evidence).toEqual(draft.evidence);
      const publication = { action: "publish", draftRevision: created.draftRevision };
      expect((await send("PUT", root + "/" + id, publication)).statusCode).toBe(422);
      expect((await send("PUT", root + "/" + id, { ...publication, action: "save",
        draft: { ...draft, scope: [{ ...draft.scope[0], reviewed: true, interfaceRevision: randomUUID() }] } })).statusCode).toBe(200);
      expect((await send("PUT", root + "/" + id, { ...publication, draftRevision: (await list())[0].draftRevision })).statusCode).toBe(422);
      expect((await send("PUT", root + "/" + id, { action: "save", draftRevision: (await list())[0].draftRevision,
        draft: { ...draft, scope: draft.scope.map((entry: object) => ({ ...entry, reviewed: true })) } })).statusCode).toBe(200);
      expect((await send("PUT", root + "/" + id, { action: "publish", draftRevision: (await list())[0].draftRevision })).statusCode).toBe(200);
      const published = (await list())[0];
      expect(published.workflow.scope[1]).toMatchObject({ valuePolicy: "visitor_text", inputName: "Quantity", reviewed: true });
      expect(published.workflow.evidence).toBeUndefined();
      expect(published.draft.evidence.recording.targets).toBe(4);
      expect(generate).toHaveBeenCalledTimes(2);

      // Exercise actual visitor authorization and the claim lifecycle using the
      // published revision. Seed only the verified plan, not an execution permission.
      expect(await processSkillIndex(ctx.db, null, signal)).toBe(true);
      const widget = (await send("POST", "/experiences", { kind: "widget", widgetType: "geo_agent", name: "Geo", builderMode: "geo_agent" })).json();
      widget.draftVersion.definition.geoAgent.skillIds = [id];
      widget.draftVersion.definition.geoAgent.guidance = { enabled: true, collapseOnStart: true, reopenOnEnd: true };
      expect((await send("PATCH", "/experiences/" + widget.id, { definition: widget.draftVersion.definition, revision: widget.draftVersion.revision })).statusCode).toBe(200);
      expect((await publish(widget.id)).statusCode).toBe(200);
      const url = origin + "/details";
      const route = `/public/sites/${publicId}/geo-agent/${widget.id}`;
      const session = await ctx.app.inject({ method: "POST", url: route + "/session", headers: { origin }, payload: { url } });
      expect(session.statusCode, session.body).toBe(200);
      const visitorHeaders = { origin, authorization: "Bearer " + session.json().token };
      const visit = (method: InjectOptions["method"], path: string, payload?: object) =>
        ctx.app.inject({ method, url: route + path + "?url=" + encodeURIComponent(url), headers: visitorHeaders, payload });
      const conversation = await visit("POST", "/conversations");
      expect(conversation.statusCode, conversation.body).toBe(201);
      const conversationId = conversation.json().conversationId;
      const path = "/conversations/" + conversationId;
      const [page] = await ctx.db.select().from(interfacePages).where(eq(interfacePages.route, "/details"));
      const consent = await visit("POST", path + "/screen-access", { revision: page.revision });
      expect(consent.statusCode, consent.body).toBe(200);
      const taskId = randomUUID();
      await ctx.db.update(geoAgentConversations).set({ adaptiveTask: { schemaVersion: 1, id: taskId, goal: "Enter quantity", step: 0, revision: 1,
        expiresAt: Date.now() + 60_000, status: "ready",
        plan: { kind: "workflow", execution: { id, revision: published.revision },
          steps: [{ page: page.id, revision: page.revision!, control: controls[1].id, instruction: "Enter quantity", completion: { type: "local_value" } }] } } })
        .where(eq(geoAgentConversations.id, conversationId));
      const task = (event: string, extra: object = {}) => visit("POST", path + "/task", { event, taskId, ...extra });
      const accepted = await task("accept", { executionConsent: true });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const state = accepted.json();
      expect(state).toMatchObject({ automatic: false, canConfirm: false, clarification: { input: { type: "text" } } });
      expect((await task("claim_operation", { revision: state.revision })).statusCode).toBe(409);
      const clarification = { revision: state.revision, clarificationId: state.clarification.id, choice: "visitor" };
      expect((await task("clarify", { ...clarification, value: "<invalid>" })).statusCode).toBe(400);
      const provided = await task("clarify", { ...clarification, value: "42" });
      expect(provided.statusCode, provided.body).toBe(200);
      expect(provided.json()).toMatchObject({ automatic: true, canConfirm: false });
      const claimed = await task("claim_operation", { revision: provided.json().revision });
      expect(claimed.statusCode, claimed.body).toBe(200);
      expect(claimed.json()).toMatchObject({ action: "type", value: "42", completion: "local_value" });
      expect((await task("claim_operation", { revision: provided.json().revision })).statusCode).toBe(409);
      const savedTask = (await ctx.db.select().from(geoAgentConversations).where(eq(geoAgentConversations.id, conversationId)))[0].adaptiveTask;
      expect(savedTask?.pendingValue).toBeUndefined();
      const verified = await task("operation_result", { revision: provided.json().revision, operationId: claimed.json().id, outcome: "verified" });
      expect(verified.statusCode, verified.body).toBe(200);
      expect(verified.json().status).toBe("completed");
      // The original request is authoritative even if the model rewrites the goal.
      await ctx.db.update(geoAgentConversations).set({ adaptiveTask: { schemaVersion: 1, id: taskId, goal: "Enter quantity", request: 'Set Quantity to 42', step: 0, revision: 1,
        expiresAt: Date.now() + 60_000, status: "ready", plan: { kind: "workflow", execution: { id, revision: published.revision },
          steps: [{ page: page.id, revision: page.revision!, control: controls[1].id, instruction: "Enter quantity", completion: { type: "local_value" } }] } } })
        .where(eq(geoAgentConversations.id, conversationId));
      const acceptedExplicit = await task("accept", { executionConsent: true });
      expect(acceptedExplicit.statusCode, acceptedExplicit.body).toBe(200);
      expect(acceptedExplicit.json()).toMatchObject({ automatic: true });
      expect(acceptedExplicit.json().clarification).toBeUndefined();
      const claimedExplicit = await task("claim_operation", { revision: acceptedExplicit.json().revision });
      expect(claimedExplicit.statusCode, claimedExplicit.body).toBe(200);
      expect(claimedExplicit.json()).toMatchObject({ action: "type", value: "42" });
      expect(generate).toHaveBeenCalledTimes(2);
    } finally {
      env.GUIDE_CAPTURE_ENABLED = previousCapture;
      env.GEO_EXECUTION_ENABLED = previousExecution;
      env.GEO_EXECUTION_SITE_IDS = previousSites;
    }
  });

  it("plans and authorizes a visitor objective without a Skill, and invalidates a claimed operation on policy change", async () => {
    const previous = [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] as const;
    env.GEO_EXECUTION_ENABLED = true; env.GEO_EXECUTION_V2_ENABLED = true; env.GEO_EXECUTION_SITE_IDS = [siteId];
    try {
      const route = "/procurement", url = origin + route;
      const control = { id: randomUUID(), label: "Supplier search", role: "textbox", selectors: ['[data-testid="supplier"]'], description: "Filters the visible suppliers.", category: "Controls", readable: true };
      const registered = await send("POST", "/knowledge/interface/pages", { name: "Procurement", route, url });
      expect(registered.statusCode, registered.body).toBe(201);
      const path = "/knowledge/interface/pages/" + registered.json().page.id;
      const draft = (await send("GET", path)).json().page;
      const edited = await send("PATCH", path, { version: draft.version, draft: { ...draft.draft, liveEnabled: true, elements: [control] } });
      expect(edited.statusCode, edited.body).toBe(200);
      expect((await send("POST", path + "/approve", { version: edited.json().page.version })).statusCode).toBe(200);
      const page = (await send("GET", path)).json().page;
      const policy = { enabled: true, denied: [], controls: [{ siteId, pageId: page.id, risk: "low", rule: {
        page: route, interfaceRevision: page.revision, targetId: control.id, operation: "type", valuePolicy: "visitor_text", inputName: control.label, allowedValues: [],
      } }] };
      const saved = await send("PUT", "/knowledge/interface/execution-policy", { revision: null, policy });
      expect(saved.statusCode, saved.body).toBe(200);
      expect((await send("PUT", "/knowledge/interface/execution-policy", { revision: null, policy })).statusCode).toBe(409);
      expect(await list()).toEqual([]);
      const widget = (await send("POST", "/experiences", { kind: "widget", widgetType: "geo_agent", name: "Geo", builderMode: "geo_agent" })).json();
      widget.draftVersion.definition.geoAgent.skillIds = [];
      widget.draftVersion.definition.geoAgent.guidance = { enabled: true, collapseOnStart: true, reopenOnEnd: true };
      expect((await send("PATCH", "/experiences/" + widget.id, { definition: widget.draftVersion.definition, revision: widget.draftVersion.revision })).statusCode).toBe(200);
      expect((await publish(widget.id)).statusCode).toBe(200);
      const root = `/public/sites/${publicId}/geo-agent/${widget.id}`;
      const session = await ctx.app.inject({ method: "POST", url: root + "/session", headers: { origin }, payload: { url } });
      expect(session.statusCode, session.body).toBe(200);
      const visitor = { origin, authorization: "Bearer " + session.json().token };
      const visit = (method: InjectOptions["method"], endpoint: string, payload?: object) => ctx.app.inject({ method, url: root + endpoint + "?url=" + encodeURIComponent(url), headers: visitor, payload });
      const conversation = await visit("POST", "/conversations");
      expect(conversation.statusCode, conversation.body).toBe(201);
      const conversationId = conversation.json().conversationId;
      const endpoint = "/conversations/" + conversationId;
      const message = await visit("POST", endpoint + "/messages", { requestId: randomUUID(), question: "Set Supplier search to Acme." });
      expect(message.statusCode, message.body).toBe(200);
      const row = (await ctx.db.select().from(geoAgentConversations).where(eq(geoAgentConversations.id, conversationId)))[0];
      expect(row.adaptiveTask?.plan).toMatchObject({ kind: "workflow", execution: { policy: true, revision: saved.json().revision } });
      const taskId = row.adaptiveTask!.id;
      const task = (event: string, payload: object = {}) => visit("POST", endpoint + "/task", { event, taskId, ...payload });
      expect((await visit("POST", endpoint + "/screen-access", { revision: page.revision })).statusCode).toBe(200);
      expect((await task("accept")).statusCode).toBe(403);
      const accepted = await task("accept", { executionConsent: true });
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(accepted.json()).toMatchObject({ automatic: true });
      const claimed = await task("claim_operation", { revision: accepted.json().revision });
      expect(claimed.statusCode, claimed.body).toBe(200);
      expect(claimed.json()).toMatchObject({ action: "type", value: "Acme" });
      expect((await task("claim_operation", { revision: accepted.json().revision })).statusCode).toBe(409);
      expect((await send("PUT", "/knowledge/interface/execution-policy", { revision: saved.json().revision, policy: { ...policy, enabled: false } })).statusCode).toBe(200);
      const result = await task("operation_result", { revision: accepted.json().revision, operationId: claimed.json().id, outcome: "verified" });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().status).toBe("paused");
    } finally {
      [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] = previous;
    }
  });

  it("progresses a Skill-independent workflow across approved pages without another model turn", async () => {
    const previous = [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] as const;
    env.GEO_EXECUTION_ENABLED = true; env.GEO_EXECUTION_V2_ENABLED = true; env.GEO_EXECUTION_SITE_IDS = [siteId];
    try {
      const firstRoute = "/invoices", lastRoute = "/results";
      const field = (label: string, selector: string) => ({ id: randomUUID(), label, role: "textbox", selectors: [`[data-testid="${selector}"]`], description: "Filters displayed results.", category: "Controls", readable: true });
      const first = field("Invoice search", "invoice-search"), last = field("Result search", "result-search");
      const link = { ...field("Billing results", "billing-results"), role: "link", destination: lastRoute, description: "Opens the results page." };
      async function approvePage(route: string, elements: object[]) {
        const registered = await send("POST", "/knowledge/interface/pages", { name: route, route, url: origin + route });
        expect(registered.statusCode, registered.body).toBe(201);
        const path = "/knowledge/interface/pages/" + registered.json().page.id;
        const page = (await send("GET", path)).json().page;
        const edited = await send("PATCH", path, { version: page.version, draft: { ...page.draft, liveEnabled: true, elements } });
        expect(edited.statusCode, edited.body).toBe(200);
        expect((await send("POST", path + "/approve", { version: edited.json().page.version })).statusCode).toBe(200);
        return (await send("GET", path)).json().page;
      }
      const end = await approvePage(lastRoute, [last]);
      const start = await approvePage(firstRoute, [first, link]);
      const rule = (page: typeof start, target: typeof first, operation: "type" | "navigate") => ({
        siteId, pageId: page.id, risk: "low", rule: { page: page.route, targetId: target.id, interfaceRevision: page.revision, operation, allowedValues: [],
          ...(operation === "type" && { valuePolicy: "visitor_text", inputName: target.label }) },
      });
      const policy = await send("PUT", "/knowledge/interface/execution-policy", { revision: null, policy: { enabled: true,
        controls: [rule(start, first, "type"), rule(start, link, "navigate"), rule(end, last, "type")], denied: [] } });
      expect(policy.statusCode, policy.body).toBe(200);
      const widget = (await send("POST", "/experiences", { kind: "widget", widgetType: "geo_agent", name: "Geo", builderMode: "geo_agent" })).json();
      widget.draftVersion.definition.geoAgent.skillIds = [];
      widget.draftVersion.definition.geoAgent.guidance = { enabled: true, collapseOnStart: true, reopenOnEnd: true };
      expect((await send("PATCH", "/experiences/" + widget.id, { definition: widget.draftVersion.definition, revision: widget.draftVersion.revision })).statusCode).toBe(200);
      expect((await publish(widget.id)).statusCode).toBe(200);
      const root = `/public/sites/${publicId}/geo-agent/${widget.id}`;
      const session = await ctx.app.inject({ method: "POST", url: root + "/session", headers: { origin }, payload: { url: origin + firstRoute } });
      expect(session.statusCode, session.body).toBe(200);
      const visitor = { origin, authorization: "Bearer " + session.json().token };
      let route = firstRoute;
      const visit = (method: InjectOptions["method"], endpoint: string, payload?: object) => ctx.app.inject({ method, url: root + endpoint + "?url=" + encodeURIComponent(origin + route), headers: visitor, payload });
      const conversation = await visit("POST", "/conversations");
      expect(conversation.statusCode, conversation.body).toBe(201);
      const conversationId = conversation.json().conversationId, endpoint = "/conversations/" + conversationId;
      const message = await visit("POST", endpoint + "/messages", { requestId: randomUUID(), question: "Set Invoice search to Acme, open Billing results, set Result search to Summary." });
      expect(message.statusCode, message.body).toBe(200);
      const row = (await ctx.db.select().from(geoAgentConversations).where(eq(geoAgentConversations.id, conversationId)))[0];
      expect(row.adaptiveTask?.plan).toMatchObject({ kind: "workflow", execution: { policy: true }, steps: [
        { control: first.id }, { control: link.id, completion: { type: "route", destination: end.id } }, { control: last.id },
      ] });
      const taskId = row.adaptiveTask!.id;
      const task = (event: string, payload: object = {}) => visit("POST", endpoint + "/task", { event, taskId, ...payload });
      const consent = await visit("POST", endpoint + "/screen-access", { revision: start.revision, scope: "site" });
      expect(consent.statusCode, consent.body).toBe(200);
      const accepted = await task("accept", { executionConsent: true });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const at = performance.now();
      const modelCalls = agentTurn.mock.calls.length;
      expect(modelCalls).toBeGreaterThan(0);
      const claim = async (revision: number) => {
        const result = await task("claim_operation", { revision });
        expect(result.statusCode, result.body).toBe(200);
        return result.json();
      };
      const outcome = async (revision: number, operationId: string) => {
        const result = await task("operation_result", { revision, operationId, outcome: "verified" });
        expect(result.statusCode, result.body).toBe(200);
        return result.json();
      };
      const initial = await claim(accepted.json().revision);
      expect(initial).toMatchObject({ action: "type", value: "Acme" });
      const next = await outcome(accepted.json().revision, initial.id);
      const navigation = await claim(next.revision);
      expect(navigation).toMatchObject({ action: "navigate" });
      route = lastRoute;
      const arrived = await task("arrive", { revision: next.revision });
      expect(arrived.statusCode, arrived.body).toBe(200);
      expect(arrived.json()).toMatchObject({ automatic: true });
      const final = await claim(arrived.json().revision);
      expect(final).toMatchObject({ action: "type", value: "Summary" });
      const completed = await outcome(arrived.json().revision, final.id);
      expect(completed.status).toBe("completed");
      // Only the initial chat request may invoke reasoning. No task progression
      // may create a new turn, and no user-visible completion precedes proof.
      const turns = await ctx.db.select().from(geoAgentTurns).where(eq(geoAgentTurns.conversationId, conversationId));
      expect(turns).toHaveLength(1);
      expect(agentTurn).toHaveBeenCalledTimes(modelCalls);
      const history = { ...field("View history", "view-history"), role: "link", description: "Opens the report history." };
      const source = await approvePage("/reports/overview", [history]);
      await approvePage("/reports/private", []);
      const settings = await send("PUT", "/knowledge/interface/execution-policy", { revision: policy.json().revision,
        policy: { enabled: true, controls: [], denied: [{ siteId, routePrefix: "/reports/restricted" }],
          websites: [{ siteId, navigation: true, inputs: false, autoApprove: false, navigationMode: "ask" }],
          pages: [{ siteId, pageId: source.id, access: "execute" }] } });
      expect(settings.statusCode, settings.body).toBe(200);
      route = source.route;
      expect((await visit("POST", endpoint + "/screen-access", { revision: source.revision, scope: "site" })).statusCode).toBe(200);
      const explorationId = randomUUID();
      await ctx.db.update(geoAgentConversations).set({ adaptiveTask: {
        schemaVersion: 1, id: explorationId, revision: 1, step: 0, status: "ready", goal: "Open history", expiresAt: Date.now() + 60000,
        plan: { kind: "workflow", execution: { id: "organization-policy", revision: settings.json().revision, policy: true },
          steps: [{ page: source.id, revision: source.revision, control: history.id, instruction: "Open history.",
            completion: { type: "explore" }, confirmValue: true }] },
      } }).where(eq(geoAgentConversations.id, conversationId));
      const explore = (event: string, data: object) => task(event, { taskId: explorationId, ...data });
      const offered = (await explore("accept", { executionConsent: true })).json();
      expect(offered).toMatchObject({ automatic: false, explore: { scope: "/reports/" }, clarification: { choices: [{ id: "approved" }, { id: "manual" }] } });
      const approved = (await explore("clarify", { revision: offered.revision, clarificationId: offered.clarification.id, choice: "approved" })).json();
      expect(approved.automatic).toBe(true);
      const claimLink = (explorePath: string) => explore("claim_operation", { revision: approved.revision, explorePath });
      for (const unsafe of ["/reports/private", "/reports/restricted", "/reports/delete", "/other/history", "/reports/history?user=1"]) {
        expect((await claimLink(unsafe)).statusCode).toBe(409);
      }
      expect((await claimLink("/reports/history")).json()).toMatchObject({ action: "navigate", target: { destination: "/reports/history" } });
      route = "/reports/history";
      expect((await explore("arrive", { revision: approved.revision })).json()).toMatchObject({ status: "completed", step: 2 });
      expect(agentTurn).toHaveBeenCalledTimes(modelCalls);
      process.stdout.write("ERP API progression (scripted model, simulated browser outcomes): " + JSON.stringify({ steps: 3, progressionMs: Math.round(performance.now() - at), chatTurns: turns.length, planningModelCalls: modelCalls, progressionModelCalls: 0 }) + "\n");
    } finally {
      [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] = previous;
    }
  });

  it("keeps independently authored drafts private and replaces only reviewed published revisions", async () => {
    const workflow = {
      metadata, mode: "guide", pages: ["/billing"], instructions: "Open Billing.\nChoose Outstanding.",
      expectedOutcome: "Outstanding invoices are displayed",
    };
    const created = await send("POST", "/agent-skills/workflows", workflow);
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json();
    const path = `/agent-skills/workflows/${id}`;
    const [draft] = await list();
    expect(draft).toMatchObject({ id, type: "natural_language", status: "draft", guideId: null, workflow: null });
    const query = (workflowPage = "/billing", ids = [id], permitted = true) =>
      retrieveSkills(ctx.db, { orgId, siteId }, ids, "bill a customer", { origin, workflowPage, permitted }, null, signal);
    expect((await query()).eligibleActions).toEqual([]);
    expect((await send("PUT", path, { action: "publish", draftRevision: draft.draftRevision })).statusCode).toBe(200);
    expect((await query()).eligibleActions).toEqual([]);
    await processSkillIndex(ctx.db, null, signal);
    const [published] = await list();
    const firstMatch = (await query()).eligibleActions[0];
    expect(firstMatch).toMatchObject({ id, versionId: published.revision, workflow });
    const tools = agentTools({
      db: ctx.db, scope: { orgId, siteId }, embedder: null, provider: null, signal,
      config: geoAgentConfig.parse({ schemaVersion: 1, appearance: {}, skillIds: [id], guidance: { enabled: true } }),
      question: "I need to bill a customer", history: [], onDelta: () => {},
      access: { origin, pageUrl: origin + "/billing", permitted: true, canStart: true },
    }, signal);
    expect((await tools.initialContext()).relevantSkills).toMatchObject([{
      name: metadata.name, guideAvailable: false, workflow: { instructions: workflow.instructions },
    }]);
    const other = await signup(ctx.app);
    const hostile = await ctx.app.inject({
      method: "PUT", url: `/orgs/${other.org.id}/sites/${siteId}${path}`,
      headers: { authorization: `Bearer ${other.accessToken}` },
      payload: { action: "disable", draftRevision: published.draftRevision },
    });
    expect(hostile.statusCode).toBe(404);
    expect((await query("/team")).eligibleActions).toEqual([]);
    expect((await query("/billing", [])).eligibleActions).toEqual([]);
    expect((await query("/billing", [id], false)).eligibleActions).toEqual([]);
    expect((await send("PUT", path, { action: "save", draftRevision: draft.draftRevision, draft: workflow })).statusCode).toBe(409);

    const edit = { ...workflow, instructions: "Use the regional invoice filter." };
    expect((await send("PUT", path, { action: "save", draftRevision: published.draftRevision, draft: edit })).statusCode).toBe(200);
    const [edited] = await list();
    expect(edited.draft).toMatchObject(edit);
    expect((await query()).eligibleActions[0]).toMatchObject({ versionId: published.revision, workflow });
    expect((await send("PUT", path, { action: "publish", draftRevision: edited.draftRevision })).statusCode).toBe(200);
    await processSkillIndex(ctx.db, null, signal);
    const [republished] = await list();
    expect(republished.revision).not.toBe(published.revision);
    expect((await query()).eligibleActions[0]).toMatchObject({ versionId: republished.revision, workflow: edit });
    expect((await send("PUT", path, { action: "disable", draftRevision: republished.draftRevision })).statusCode).toBe(200);
    expect((await query()).eligibleActions).toEqual([]);
    const [disabled] = await list();
    expect((await send("PUT", path, { action: "delete", draftRevision: disabled.draftRevision })).statusCode).toBe(200);
    expect(await list()).toEqual([]);
  });

  it("allows incomplete input drafts but rejects publication and cross-origin paths", async () => {
    const draft = { metadata, mode: "execute", instructions: "Filter invoices.", expectedOutcome: "Filtered invoices are shown" };
    const path = "/agent-skills/workflows";
    expect((await send("POST", path, { ...draft, pages: ["//outside.test"] })).statusCode).toBe(400);
    const incomplete = await send("POST", path, { ...draft, scope: [{ operation: "type", targetId: "search", page: "/billing" }] });
    expect(incomplete.statusCode).toBe(201);
    const record = (await list()).find((item: { id: string }) => item.id === incomplete.json().id);
    expect((await send("PUT", `${path}/${record.id}`, { action: "publish", draftRevision: record.draftRevision })).statusCode).toBe(422);
    expect((await send("POST", path, draft)).statusCode).toBe(201);
    const [created] = await list();
    expect((await send("PUT", `${path}/${created.id}`, { action: "publish", draftRevision: created.draftRevision })).statusCode).toBe(422);
    expect((await list())[0]).toMatchObject({ status: "draft", workflow: null, enabled: false });
  });

  it("binds Execute publication to a rollout site, reviewed target, and current interface revision", async () => {
    const prior = { enabled: env.GEO_EXECUTION_ENABLED, sites: env.GEO_EXECUTION_SITE_IDS };
    const page = "/billing";
    const target = { id: randomUUID(), label: "Invoice filter", role: "button" as const, category: "Controls" as const,
      description: "Opens the invoice filter.", selectors: ['[data-testid="invoice-filter"]'], readable: true };
    const consequential = { ...target, id: randomUUID(), label: "Save invoice", description: "Creates a persistent invoice.",
      selectors: ['[data-testid="save-invoice"]'] };
    const selection = { ...target, id: randomUUID(), label: "Product", role: "combobox" as const,
      description: "Select the product for the purchase order.", selectors: ['[data-testid="product"]'] };
    const registration = await send("POST", "/knowledge/interface/pages", { name: "Billing", route: page, url: origin + page });
    expect(registration.statusCode, registration.body).toBe(201);
    const endpoint = "/knowledge/interface/pages/" + registration.json().page.id;
    const existing = (await send("GET", endpoint)).json().page;
    const updated = await send("PATCH", endpoint, { version: existing.version, draft: {
      ...existing.draft, liveEnabled: true, elements: [target, consequential, selection],
    } });
    expect(updated.statusCode, updated.body).toBe(200);
    const approved = await send("POST", endpoint + "/approve", { version: updated.json().page.version });
    expect(approved.statusCode, approved.body).toBe(200);
    const draft = { metadata, mode: "execute", instructions: "Open the invoice filter.", expectedOutcome: "Filter options appear." };
    try {
      env.GEO_EXECUTION_ENABLED = true;
      env.GEO_EXECUTION_SITE_IDS = [];
      const publishScope = async (targetId: string, reviewed?: true, select = false) => {
        const workflow = await send("POST", "/agent-skills/workflows", {
          ...draft, scope: [{ page, targetId, reviewed, operation: select ? "select" : "click", ...(select && { allowedValues: ["Boxes"] }) }],
        });
        expect(workflow.statusCode, workflow.body).toBe(201);
        const { id } = workflow.json();
        const record = (await list()).find((record: { id: string }) => record.id === id);
        return send("PUT", `/agent-skills/workflows/${id}`, { action: "publish", draftRevision: record.draftRevision });
      };
      expect((await publishScope(target.id, true)).statusCode).toBe(422);
      env.GEO_EXECUTION_SITE_IDS = [siteId];
      expect((await publishScope(target.id)).statusCode).toBe(422);
      expect((await publishScope(consequential.id, true)).statusCode).toBe(422);
      expect((await publishScope(target.id, true)).statusCode).toBe(200);
      const published = (await list()).find((record: { enabled: boolean }) => record.enabled);
      const revision = approved.json().page.revision;
      expect(operationFor(published.workflow, { route: page, revision }, target)).toMatchObject({ interfaceRevision: revision, reviewed: true });
      expect(operationFor(published.workflow, { route: page, revision: "changed" }, target)).toBeUndefined();
      expect((await publishScope(selection.id, true, true)).statusCode).toBe(422);
      generate.mockResolvedValueOnce({ text: JSON.stringify({ chunks: [{ index: 0, actions: [{
        operation: "Select a local form value", entity: "Product", quote: "Control: Product (combobox). Select the product for the purchase order.",
        names: [{ label: "Product", kind: "documented" }], roles: ["combobox"], status: "unconditional", risk: "low", preconditions: "", outcome: "Product is selected for review", reveals: [],
      }] }] }), provider: "mock", model: "suggest", usage: { promptTokens: 200, completionTokens: 80, totalTokens: 280 } });
      expect((await publishScope(selection.id, true, true)).statusCode).toBe(200);
      const reviewed = (await list()).find((record: { enabled: boolean; workflow?: { scope: { targetId: string }[] } }) => record.enabled && record.workflow?.scope[0]?.targetId === selection.id);
      expect(operationFor(reviewed.workflow, { route: page, revision }, selection)?.semanticReview).toBeDefined();
      expect(operationFor(reviewed.workflow, { route: page, revision }, { ...selection, description: "Select the product and submit the purchase order." })).toBeUndefined();
    } finally {
      env.GEO_EXECUTION_ENABLED = prior.enabled;
      env.GEO_EXECUTION_SITE_IDS = prior.sites;
    }
  });

  it("requires publication and explicit opt-in, validates inputs, isolates orgs, and enforces revision checks", async () => {
    const draft = await guide();
    const path = `/agent-skills/${draft.id}`;
    const approved = { enabled: true, metadata };
    expect((await send("PUT", path, { guideVersionId: draft.draftVersion.id, expectedRevision: null, skill: approved })).statusCode).toBe(404);
    expect((await publish(draft.id, { enabled: true })).statusCode).toBe(400);
    const published = await publish(draft.id);
    expect(published.statusCode, published.body).toBe(200);
    expect(await list()).toEqual([]);
    const guideVersionId = published.json().publishedVersionId;
    const request = { guideVersionId, expectedRevision: null, skill: approved };
    const activated = await send("PUT", path, request);
    expect(activated.statusCode, activated.body).toBe(200);
    const skill = activated.json().skill;
    expect(skill).toMatchObject({ status: "pending", entryPath: "/billing", guideVersionId });
    expect((await send("PUT", path, request)).statusCode).toBe(409);
    const repeated = await send("PUT", path, { ...request, expectedRevision: skill.revision });
    expect(repeated.json().skill.revision).toBe(skill.revision);
    expect(await list()).toHaveLength(1);
    const other = await signup(ctx.app);
    const hostile = await ctx.app.inject({ method: "PUT", url: `/orgs/${other.org.id}/sites/${siteId}${path}`, headers: { authorization: `Bearer ${other.accessToken}` }, payload: request });
    expect(hostile.statusCode).toBe(404);

    const edited = await send("PUT", path, { ...request, expectedRevision: skill.revision,
      skill: { enabled: true, metadata: { ...metadata, description: "Save a new invoice in Billing." } } });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().skill.revision).not.toBe(skill.revision);
    expect(await processSkillIndex(ctx.db, embedding, signal)).toBe(true);
    expect((await list())[0].status).toBe("ready");
    const match = (await list())[0];
    const scope = { orgId, siteId };
    const hybrid = await retrieveSkills(ctx.db, scope, [match.id], "I need to bill a customer", { origin }, embedding, signal);
    expect(hybrid.eligibleActions[0]?.id).toBe(match.id);
    expect(hybrid.embeddingTokens).toBe(12);
    const unauthorized = await retrieveSkills(ctx.db, { ...scope, orgId: other.org.id }, [match.id], metadata.name, { origin }, embedding, signal);
    expect(unauthorized.eligibleActions).toEqual([]);
    const disallowed = await retrieveSkills(ctx.db, scope, [match.id], metadata.name, { permitted: false, inspect: true }, null, signal);
    expect(disallowed.candidates[0]).toMatchObject({ eligible: false, reason: "widget_targeting" });
    const failedEmbedding = { ...embedding, embed: async () => { throw new Error("offline"); } };
    const keyword = await retrieveSkills(ctx.db, scope, [match.id], metadata.name, {}, failedEmbedding, signal);
    expect(keyword.eligibleActions[0]?.id).toBe(match.id);
    expect(keyword.degraded).toBe(true);
  });

  it("isolates obsolete jobs, supports recovery, and excludes republished, paused, and deleted guides", async () => {
    const draft = await guide();
    const approved = { enabled: true, metadata };
    const published = await publish(draft.id, approved);
    expect(published.statusCode, published.body).toBe(200);
    const [old] = await list();
    const broken = { ...embedding, embed: async () => { throw new Error("offline"); } };
    await processSkillIndex(ctx.db, broken, signal);
    expect((await list())[0].status).toBe("failed");
    const path = `/agent-skills/${draft.id}`;
    expect((await send("PUT", path, { guideVersionId: old.guideVersionId, expectedRevision: old.revision, skill: approved })).statusCode).toBe(200);
    let finish!: () => void;
    let claimed!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    const entered = new Promise<void>(resolve => { claimed = resolve; });
    const delayed = { ...embedding, async embed() { claimed(); await waiting; return { vectors: [[1, 0]], tokens: 12 }; } };
    const worker = processSkillIndex(ctx.db, delayed, signal);
    await entered;
    const newer = await publish(draft.id, { enabled: true, metadata: { ...metadata, description: "Create a customer invoice." } });
    expect(newer.statusCode, newer.body).toBe(200);
    finish();
    await worker;
    expect((await list())[0]).toMatchObject({ status: "pending", id: old.id, guideVersionId: newer.json().publishedVersionId });
    await processSkillIndex(ctx.db, null, signal);
    const query = () => retrieveSkills(ctx.db, { orgId, siteId }, [old.id], metadata.name, { origin }, null, signal);
    expect((await query()).eligibleActions[0]?.id).toBe(old.id);
    expect((await publish(draft.id)).statusCode).toBe(200);
    expect((await list())[0].status).toBe("unavailable");
    expect((await query()).eligibleActions).toEqual([]);
    expect((await publish(draft.id, approved)).statusCode).toBe(200);
    await processSkillIndex(ctx.db, null, signal);
    expect((await send("POST", `/experiences/${draft.id}/pause`)).statusCode).toBe(200);
    expect((await query()).eligibleActions).toEqual([]);
    const [paused] = await list();
    expect((await send("PUT", path, { guideVersionId: paused.guideVersionId, expectedRevision: paused.revision, skill: { enabled: false } })).statusCode).toBe(200);
    expect((await list())[0].status).toBe("disabled");
    expect((await send("DELETE", `/experiences/${draft.id}`)).statusCode).toBe(204);
    expect(await ctx.db.select().from(agentSkills)).toEqual([]);
  });

  it("validates metadata suggestions and does not expose recommendations in public streams or history", async () => {
    const draft = await guide();
    const suggested = { versionId: draft.draftVersion.id, revision: draft.draftVersion.revision };
    const path = `/agent-skills/${draft.id}/suggest`;
    const output = { provider: "mock", model: "suggest", usage: { promptTokens: 60, completionTokens: 20, totalTokens: 80 } };
    generate.mockResolvedValueOnce({ ...output, text: "invalid JSON" });
    expect((await send("POST", path, suggested)).json().method).toBe("manual");
    const { preconditions, ...modelMetadata } = metadata;
    generate.mockResolvedValueOnce({ ...output, text: JSON.stringify(modelMetadata) });
    expect((await send("POST", path, suggested)).json()).toMatchObject({ method: "ai", metadata });
    expect(await list()).toEqual([]);

    const published = await publish(draft.id, { enabled: true, metadata });
    expect(published.statusCode, published.body).toBe(200);
    await processSkillIndex(ctx.db, null, signal);
    const [skill] = await list();
    const geo = (await send("POST", "/experiences", { kind: "widget", widgetType: "geo_agent", builderMode: "geo_agent", name: "Geo" })).json();
    const definition = geo.draftVersion.definition;
    definition.geoAgent.skillIds = [skill.id];
    definition.geoAgent.guidance = { enabled: true, collapseOnStart: true, reopenOnEnd: true };
    const configured = await send("PATCH", `/experiences/${geo.id}`, { definition, revision: geo.draftVersion.revision });
    expect(configured.statusCode, configured.body).toBe(200);
    const previewPath = `/experiences/${geo.id}/geo-agent/preview`;
    const preview = await send("POST", previewPath, { config: definition.geoAgent, question: "I need to bill a customer.", evaluation: { mode: "visitor", url: origin + "/settings", targeting: definition.targeting } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ permitted: true, decision: { decision: "recommend_skill", skillId: skill.id },
      candidates: [{ id: skill.id, eligible: true }], message: metadata.description });
    expect(await ctx.db.select().from(geoAgentConversations)).toEqual([]);

    expect((await publish(geo.id)).statusCode).toBe(200);
    const route = `/public/sites/${publicId}/geo-agent/${geo.id}`;
    const url = origin + "/settings";
    const session = await ctx.app.inject({ method: "POST", url: route + "/session", headers: { origin }, payload: { url } });
    expect(session.statusCode, session.body).toBe(200);
    const visitor = { origin, authorization: `Bearer ${session.json().token}` };
    const qs = "?url=" + encodeURIComponent(url);
    const conversation = await ctx.app.inject({ method: "POST", url: route + "/conversations" + qs, headers: visitor });
    expect(conversation.statusCode, conversation.body).toBe(201);
    const endpoint = route + "/conversations/" + conversation.json().conversationId;
    const turn = await ctx.app.inject({ method: "POST", url: endpoint + "/messages" + qs, headers: visitor, payload: { requestId: crypto.randomUUID(), question: metadata.name } });
    expect(turn.statusCode, turn.body).toBe(200);
    const result = JSON.parse(turn.body.trim().split("\n").at(-1)!).result;
    expect(result).toEqual({ schemaVersion: 1, conversationId: conversation.json().conversationId, messageId: expect.any(String),
      actions: [expect.objectContaining({ type: "start_guide", actionId: expect.any(String) })], citations: [], message: metadata.description });
    expect(turn.body).not.toContain(skill.id);
    const [row] = await ctx.db.select().from(geoAgentTurns).where(eq(geoAgentTurns.id, result.messageId));
    expect(row.skillDiagnostics?.recommendation).toMatchObject({ decision: "recommend_skill", skillId: skill.id });
    const history = await ctx.app.inject({ method: "GET", url: endpoint + qs, headers: visitor });
    expect(history.statusCode).toBe(200);
    expect(history.body).not.toContain(skill.id);
    expect(history.json().messages[0].answer.actions).toEqual(result.actions);
  });
  it("requires a signed identity that satisfies the guide audience in visitor simulation", async () => {
    const draft = await guide();
    const now = new Date();
    const [tracked] = await ctx.db.insert(trackedUsers).values({ siteId, externalUserId: "manager", firstSeenAt: now, lastSeenAt: now,
      firstIdentifiedAt: now, lastIdentifiedAt: now }).returning();
    await ctx.db.insert(trackedUserProperties).values({ trackedUserId: tracked.id, siteId, name: "plan", value: "pro", valueType: "string",
      source: "identify", firstSeenAt: now, lastSeenAt: now });
    const segment = await send("POST", "/segments", { name: "Billing managers", definition: { logic: "and",
      conditions: [{ type: "user_property", propertyName: "plan", operator: "equals", value: "pro" }] } });
    expect(segment.statusCode, segment.body).toBe(201);
    const { definition, revision } = draft.draftVersion;
    definition.targeting.audience = { type: "segment", segmentId: segment.json().id };
    const changed = await send("PATCH", `/experiences/${draft.id}`, { settings: { targeting: definition.targeting }, revision });
    expect(changed.statusCode, changed.body).toBe(200);
    const published = await publish(draft.id, { enabled: true, metadata });
    expect(published.statusCode, published.body).toBe(200);
    await processSkillIndex(ctx.db, null, signal);
    const [skill] = await list();
    const geo = (await send("POST", "/experiences", { kind: "widget", widgetType: "geo_agent", builderMode: "geo_agent", name: "Geo" })).json();
    const config = geo.draftVersion.definition.geoAgent;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    config.identityPublicKey = publicKey.export({ type: "spki", format: "pem" }).toString();
    config.skillIds = [skill.id];
    config.guidance = { enabled: true, collapseOnStart: true, reopenOnEnd: true };
    const token = (iss: string, sub: string) => {
      const encoded = [JSON.stringify({ alg: "EdDSA" }), JSON.stringify({ iss, sub, aud: "movcues-geo-agent", exp: Math.floor(Date.now() / 1000) + 120 })]
        .map(value => Buffer.from(value).toString("base64url")).join(".");
      return `${encoded}.${sign(null, Buffer.from(encoded), privateKey).toString("base64url")}`;
    };
    const preview = (mode: "admin" | "visitor", identityToken?: string) => send("POST", `/experiences/${geo.id}/geo-agent/preview`, {
      config, question: metadata.name, evaluation: { mode, url: origin + "/settings", targeting: geo.draftVersion.definition.targeting, identityToken },
    });
    for (const mode of ["admin", "visitor"] as const) {
      const anonymous = await preview(mode);
      expect(anonymous.statusCode, anonymous.body).toBe(200);
      expect(anonymous.json().decision.decision).not.toBe("recommend_skill");
      expect(anonymous.json().candidates[0].reason).toBe("verified_identity_required");
    }
    expect((await preview("visitor", token("foreign-site", "manager"))).statusCode).toBe(401);
    expect((await preview("visitor", token(publicId, "unknown-manager"))).json().candidates[0].reason).toBe("audience_restricted");
    expect((await preview("visitor", token(publicId, "manager"))).json().decision.decision).toBe("recommend_skill");
  });

});
