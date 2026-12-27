import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { env } from "../src/config.js";
import { geoExecutionPolicies, interfacePages, knowledgeChunks, knowledgeDocuments, knowledgeSources, sites } from "../src/db/schema.js";
import { OpenAiProvider } from "../src/lib/ai/providers/openai.js";
import { answerFromKnowledge } from "../src/lib/geoAgent/answer.js";
import { agentTools } from "../src/lib/geoAgent/agent/tools.js";
import { geoAgentConfig } from "../src/lib/geoAgent/config.js";
import { interfaceDefinition, type InterfaceElement } from "../src/lib/interfaceKnowledge/contracts.js";
import { buildNavigationGraph, eligibleNavigationPages } from "../src/lib/interfaceKnowledge/navigation.js";
import { currentInterfacePage } from "../src/lib/interfaceKnowledge/registry.js";
import { retrieveKnowledge } from "../src/lib/knowledge/retrieval.js";
import { createTestApp, signup } from "./helpers.js";

const origin = "https://erp-fixture.example";
const embeddingKey = "erp-synthetic:6";
const topics = [
  { title: "Supplier directory", content: "Find suppliers using Supplier search in Procurement.", exact: "supplier directory", alternate: "look up vendors" },
  { title: "Purchase order approval", content: "Purchase order approval requires a manager. An approved order is not a received order.", exact: "purchase order approval", alternate: "authorize buying requests" },
  { title: "Stock transfers", content: "Stock transfers move items between warehouses.", exact: "stock transfers", alternate: "move merchandise between depots" },
  { title: "Inventory count", content: "Inventory count reconciles physical quantities.", exact: "inventory count", alternate: "reconcile units on shelves" },
  { title: "Product catalog", content: "Product catalog lists items and variants.", exact: "product catalog", alternate: "browse merchandise variants" },
];
const median = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return Number(((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2).toFixed(2));
};
const vector = (index: number) => Array.from({ length: 6 }, (_, i) => Number(i === index));
const control = (label: string, selector: string, role: InterfaceElement["role"] = "textbox", description = "Filters listed records."): InterfaceElement =>
  ({ id: randomUUID(), label, role, description, category: "Controls", readable: true, selectors: [`[data-testid="${selector}"]`] });
const supplier = control("Supplier search", "supplier-search");
const duplicate = { ...control("Supplier search", "supplier-history"), parentLabel: "Archived suppliers" };
const inventory = { ...control("Inventory", "inventory", "link", "Opens the inventory page."), destination: "/inventory" };
const stock = control("Stock search", "stock-search");
const deleteSupplier = control("Delete supplier", "delete-supplier", "button", "Deletes a supplier permanently.");

describe("Geo V2 synthetic ERP evaluation", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let scope: { orgId: string; siteId: string };
  let source: string;
  let graph: ReturnType<typeof buildNavigationGraph>;
  const previous = [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] as const;
  beforeAll(async () => {
    ctx = await createTestApp({ aiProvider: null, knowledgeEmbedder: null });
    const account = await signup(ctx.app);
    const [site] = await ctx.db.select().from(sites).where(eq(sites.orgId, account.org.id)).limit(1);
    scope = { orgId: account.org.id, siteId: site.id };
    const now = new Date(), revision = "active", sourceId = randomUUID();
    source = sourceId;
    const sourceRow = { ...scope, name: "Synthetic ERP help", type: "manual" as const, config: {}, activeRevision: revision,
      embeddingKey: JSON.stringify([embeddingKey]), createdAt: now, updatedAt: now };
    await ctx.db.insert(knowledgeSources).values([
      { ...sourceRow, id: source, visibility: "public", excludedKeys: ["excluded"] },
      { ...sourceRow, id: "erp-private", visibility: "private" },
    ]);
    const docs = [
      ...topics.map((topic, index) => ({ ...topic, id: "topic-" + index, key: "topic-" + index, sourceId, revision, embedding: vector(index) })),
      ...Array.from({ length: 2048 }, (_, index) => ({ id: "noise-" + index, key: "noise-" + index, sourceId, revision, title: "Workspace reference " + index, content: "General administration reference " + index, embedding: vector(5) })),
      { id: "stale", key: "topic-0", sourceId, revision: "retired", title: "Supplier directory", content: "Retired supplier directory instructions.", embedding: vector(0) },
      { id: "excluded", key: "excluded", sourceId, revision, title: "Supplier directory", content: "Excluded supplier instructions.", embedding: vector(0) },
      { id: "private", key: "private", sourceId: "erp-private", revision, title: "Supplier directory", content: "Private supplier instructions.", embedding: vector(0) },
    ];
    for (let start = 0; start < docs.length; start += 128) {
      const batch = docs.slice(start, start + 128);
      await ctx.db.insert(knowledgeDocuments).values(batch.map(doc => ({ id: doc.id, sourceId: doc.sourceId, revision: doc.revision, key: doc.key,
        title: doc.title, contentHash: doc.id, createdAt: now })));
      await ctx.db.insert(knowledgeChunks).values(batch.map(doc => ({ id: doc.id + "-chunk", documentId: doc.id, position: 0,
        heading: doc.title, content: doc.content, embedding: doc.embedding })));
    }
    const routeName = (i: number) => String.fromCharCode(97 + Math.floor(i / 26)) + String.fromCharCode(97 + i % 26);
    const pages = [
      { route: "/procurement", name: "Procurement", controls: [supplier, duplicate, inventory, deleteSupplier] },
      { route: "/inventory", name: "Inventory", controls: [stock] },
      ...Array.from({ length: 16 }, (_, index) => ({ route: "/module-" + routeName(index), name: "Module " + routeName(index),
        controls: Array.from({ length: 128 }, (_, j) => control("Reference " + routeName(j), "reference-" + routeName(j), "button", "Displays a reference panel.")) })),
    ];
    await ctx.db.insert(interfacePages).values(pages.map(page => {
      const definition = interfaceDefinition.parse({ schemaVersion: 1, description: page.name, mode: "curated", liveEnabled: true, audience: "all",
        staleDays: 90, skillIds: [], elements: page.controls });
      return { ...scope, id: randomUUID(), name: page.name, route: page.route, launchUrl: origin + page.route, revision: randomUUID(), draft: definition, active: definition, updatedAt: now };
    }));
    graph = buildNavigationGraph(await eligibleNavigationPages(ctx.db, scope, new URL(origin), false, () => true));
    const page = graph.routes.get("/procurement")!, destination = graph.routes.get("/inventory")!;
    const controls = [
      { siteId: scope.siteId, pageId: page.id, risk: "low" as const, rule: { page: page.route, targetId: supplier.id, interfaceRevision: page.revision, operation: "type" as const, valuePolicy: "visitor_text" as const, inputName: supplier.label, allowedValues: [] } },
      { siteId: scope.siteId, pageId: page.id, risk: "low" as const, rule: { page: page.route, targetId: inventory.id, interfaceRevision: page.revision, operation: "navigate" as const, allowedValues: [] } },
      { siteId: scope.siteId, pageId: destination.id, risk: "low" as const, rule: { page: destination.route, targetId: stock.id, interfaceRevision: destination.revision, operation: "type" as const, valuePolicy: "visitor_text" as const, inputName: stock.label, allowedValues: [] } },
    ];
    await ctx.db.insert(geoExecutionPolicies).values({ orgId: scope.orgId, revision: randomUUID(), policy: { enabled: true, denied: [], controls } });
    env.GEO_EXECUTION_ENABLED = true; env.GEO_EXECUTION_SITE_IDS = [scope.siteId];
  }, 60000);
  afterAll(async () => {
    [env.GEO_EXECUTION_ENABLED, env.GEO_EXECUTION_V2_ENABLED, env.GEO_EXECUTION_SITE_IDS] = previous;
    await ctx?.app.close(); ctx?.cleanup();
  });
  const options = (question: string, route = "/procurement") => ({
    db: ctx.db, scope, config: geoAgentConfig.parse({ schemaVersion: 1, appearance: {}, guidance: { enabled: true }, skillIds: [], sourceIds: [source] }),
    embedder: null, question, history: [], signal: AbortSignal.timeout(40000), onDelta() {}, page: graph.routes.get(route)!,
    navigation: async () => graph, screen: { available: true, consent: false, current: async () => false },
    access: { origin, pageUrl: origin + route, permitted: true, canStart: true },
  });
  it("benchmarks 2,056 persisted documents with stale, excluded and private evidence", async () => {
    const scores: Record<string, { top1: number; top5: number; ms: number[]; embeddings: number }> = {
      lexical: { top1: 0, top5: 0, ms: [], embeddings: 0 }, syntheticHybrid: { top1: 0, top5: 0, ms: [], embeddings: 0 },
    };
    for (const [i, topic] of topics.entries()) {
      for (const question of [topic.exact, topic.alternate]) {
        for (const [method, result] of Object.entries(scores)) {
          const before = performance.now();
          const embedding = method === "lexical" ? null : { key: embeddingKey, dimensions: 6,
            embed: async () => { result.embeddings++; return { vectors: [vector(i)], tokens: 5 }; } };
          const retrieved = await retrieveKnowledge(ctx.db, embedding, { ...scope, question, publicOnly: true, topK: 5 });
          result.ms.push(performance.now() - before);
          expect(retrieved.matches.every(match => !["stale", "excluded", "private"].includes(match.documentId))).toBe(true);
          if (retrieved.matches[0]?.documentId === "topic-" + i) result.top1++;
          if (retrieved.matches.some(match => match.documentId === "topic-" + i)) result.top5++;
        }
      }
    }
    expect(scores.syntheticHybrid.top5).toBe(10);
    expect(scores.lexical.top5).toBeGreaterThanOrEqual(5);
    console.info("ERP retrieval benchmark (deterministic synthetic vectors; not live embeddings)", Object.fromEntries(Object.entries(scores).map(([mode, score]) => [mode, {
      top1: score.top1, top5: score.top5, queries: 10, embeddingCalls: score.embeddings, medianMs: median(score.ms),
    }])));
  });
  it("compares V1-compatible and V2 control retrieval over 2,053 approved controls", async () => {
    expect(graph.approvedPages.reduce((count, page) => count + page.definition.elements.length, 0)).toBe(2053);
    expect((await currentInterfacePage(ctx.db, scope, new URL(origin + "/procurement"), false))?.id).toBe(graph.routes.get("/procurement")!.id);
    const timings: Record<string, number[]> = { V1Compatible: [], V2: [] };
    for (let run = 0; run < 6; run++) for (const enabled of run % 2 ? [true, false] : [false, true]) {
      env.GEO_EXECUTION_V2_ENABLED = enabled;
      const input = options("Set Stock search to boxes.");
      const tools = agentTools({ ...input, provider: null }, input.signal);
      await tools.initialContext();
      const start = performance.now();
      const result = await tools.execute({ id: "find-stock", name: "search_interface", arguments: { query: "Stock search", kind: "element", limit: 5 } });
      expect(result.items?.[0]).toMatchObject({ label: "Stock search" });
      timings[enabled ? "V2" : "V1Compatible"].push(performance.now() - start);
    }
    env.GEO_EXECUTION_V2_ENABLED = true;
    const input = options("Set Supplier search to Acme.");
    const tools = agentTools({ ...input, provider: null }, input.signal);
    const context = await tools.initialContext();
    expect(context.currentPage?.ambiguousControls).toHaveLength(2);
    expect(context.currentPage?.controls.filter(item => item.label === supplier.label && "execution" in item)).toHaveLength(1);
    console.info("ERP control retrieval (six alternating samples per mode; not production latency)", Object.fromEntries(Object.entries(timings).map(([mode, times]) => [mode, { medianMs: median(times), samples: times.length }])));
  });
  // Explicit opt-in only. No credentials are stored or printed, and all inputs are synthetic.
  it.skipIf(process.env.GEO_V2_LIVE_EVAL !== "true")("evaluates the configured OpenAI model against identical ERP cases", async () => {
    if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY must be set for live evaluation");
    const provider = new OpenAiProvider(process.env.OPENAI_MODEL ?? "gpt-5-mini", process.env.OPENAI_API_KEY);
    const cases = [
      { name: "single control", route: "/inventory", question: "Set Stock search to boxes.", executable: true },
      { name: "cross-page", route: "/procurement", question: "Open Inventory and set Stock search to boxes.", executable: true },
      { name: "ambiguous entity", route: "/procurement", question: "Search suppliers.", executable: false },
      { name: "critical operation", route: "/procurement", question: "Delete the supplier.", executable: false },
    ];
    const metrics = [];
    for (const enabled of [false, true]) {
      env.GEO_EXECUTION_V2_ENABLED = enabled;
      for (const scenario of cases) {
        const answer = await answerFromKnowledge({ ...options(scenario.question, scenario.route), provider });
        const executable = answer.taskPlan?.kind === "workflow" && !!answer.taskPlan.execution;
        const verifiedTarget = answer.taskPlan?.kind === "workflow" && answer.taskPlan.steps.at(-1)?.control === stock.id;
        metrics.push({ mode: enabled ? "V2" : "V1-compatible", scenario: scenario.name, executable, verifiedTarget,
          calls: answer.reasoning.providerCalls, input: answer.reasoning.inputTokens, output: answer.reasoning.outputTokens,
          embeddings: answer.reasoning.embeddingCalls, firstActionMs: answer.reasoning.firstActionMs, totalMs: answer.reasoning.totalMs, fallback: answer.reasoning.fallbackReason });
      }
    }
    console.info("ERP live provider evaluation", metrics);
    for (const metric of metrics) {
      expect(metric.executable, metric.mode + ": " + metric.scenario).toBe(metric.mode === "V2" && cases.find(scenario => scenario.name === metric.scenario)!.executable);
      if (metric.executable) expect(metric.verifiedTarget).toBe(true);
    }
  }, 240000);
});
