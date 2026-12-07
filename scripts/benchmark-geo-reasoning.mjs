import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createTestApp, signup } from "../tests/helpers.ts";
import { fact, geoTool, geoTranscript, geoTurn } from "../tests/fixtures/geo-model.ts";
import { answerFromKnowledge as updated } from "../src/lib/geoAgent/answer.ts";
import { geoAgentConfig } from "../src/lib/geoAgent/config.ts";
import { buildNavigationGraph } from "../src/lib/interfaceKnowledge/navigation.ts";
import { processKnowledgeJob } from "../src/lib/knowledge/jobs.ts";

if (process.env.NODE_ENV !== "test" || !process.argv[2]) {
  throw new Error("Run with NODE_ENV=test and pass the baseline backend checkout directory.");
}

const baseline = pathToFileURL(resolve(process.argv[2], "src/lib/geoAgent/answer.ts"));
const { answerFromKnowledge: original } = await import(baseline.href);
const ctx = await createTestApp({ aiProvider: null, knowledgeEmbedder: null });
try {
  const owner = await signup(ctx.app);
  const headers = { authorization: "Bearer " + owner.accessToken };
  const site = (await ctx.app.inject({ url: "/auth/onboarding", headers })).json().site;
  const scope = { orgId: owner.org.id, siteId: site.id };
  const source = await ctx.app.inject({ url: `/orgs/${scope.orgId}/sites/${scope.siteId}/knowledge/sources`, headers, method: "POST", payload: {
    type: "manual", visibility: "public", name: "Invoice export", config: {
      title: "Invoice export", content: "Export invoices from the Billing tab.",
    },
  } });
  const config = geoAgentConfig.parse({ schemaVersion: 1, appearance: {}, sourceIds: [source.json().source.id] });
  const signal = new AbortController().signal;
  await processKnowledgeJob(ctx.db, null, signal);
  const definition = { schemaVersion: 1, description: "", mode: "curated", liveEnabled: true, audience: "all", staleDays: 30, skillIds: [], elements: [] };
  const link = (label, destination) => ({ id: label, role: "link", category: "Navigation", label, description: "", readable: true, selectors: [], destination });
  const home = { name: "Home", id: "home", revision: "r1", route: "/home", definition: { ...definition, elements: [link("Settings", "/settings")] } };
  const settings = { name: "Settings", id: "settings", revision: "r1", route: "/settings", definition: { ...definition, elements: [link("Billing", "/billing")] } };
  const billing = { name: "Billing", id: "billing", revision: "r1", route: "/billing", definition };
  const graph = buildNavigationGraph([home, settings, billing]);
  const { db } = ctx;
  const provider = { name: "mock", model: "fixture",
    async generate() {
      const turn = geoTurn();
      return { ...turn, text: JSON.stringify({ lines: ["Export invoices from the Billing tab. [[K1]]"] }) };
    },
    async agentTurn(input) {
      const { question, get } = geoTranscript(input);
      if (question === "Hello") return geoTurn([{ kind: "greeting", text: "Hello! How can I help?" }]);
      if (question.includes("go to")) {
        const found = get("search_interface");
        if (!found) return geoTurn([], [geoTool("search_interface", { query: "Billing", kind: "page" })]);
        const planned = get("plan_navigation");
        if (!planned) return geoTurn([], [geoTool("plan_navigation", { destination: found.items[0].page.ref })]);
        if (!get("start_task")) return geoTurn([], [geoTool("start_task", { plan: planned.verifiedPlan })]);
        return geoTurn(planned.steps.map(step => fact(step.instruction, planned.evidence)), [], get("start_task").proposal);
      }
      const found = get("search_knowledge");
      if (!found) return geoTurn([], [geoTool("search_knowledge", { query: "export invoices" })]);
      return geoTurn([fact("Export invoices from the Billing tab.", found.items[0].evidence)]);
    },
  };

  for (const [scenario, question] of Object.entries({ greeting: "Hello", knowledge: "How do I export invoices?", route: "How do I go to Billing?" })) {
    for (const [branch, answer, extra] of [
      ["base", original, { publicOnly: true, ...(scenario === "route" && { navigation: { graph, source: home.id } }) }],
      ["llm-first", updated, { access: { permitted: true, canStart: true }, ...(scenario === "route" && { page: home, navigation: async () => graph }) }],
    ]) {
      const totals = [], first = [], retrieval = [];
      let result;
      for (let iteration = 0; iteration < 60; iteration++) {
        const start = performance.now();
        let firstDelta;
        result = await answer({ db, scope, provider, config, question, signal, embedder: null, history: [], ...extra,
          onDelta() { firstDelta ??= performance.now() - start; },
        });
        if (iteration >= 10) {
          totals.push(performance.now() - start);
          first.push(firstDelta);
          retrieval.push(result.retrievalMs);
        }
      }
      const percentile = (values, p) => +(values.sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]).toFixed(2);
      console.log(JSON.stringify({ scenario, branch, samples: totals.length, p50Ms: percentile(totals, .5), p95Ms: percentile(totals, .95),
        firstDeltaP50Ms: percentile(first, .5), retrievalP50Ms: percentile(retrieval, .5),
        modelCalls: result.reasoning.providerCalls, toolCalls: result.reasoning.toolCalls ?? 0, inputTokens: result.reasoning.inputTokens,
        outputTokens: result.reasoning.outputTokens, fixtureTokens: result.tokens }));
    }
  }
} finally {
  await ctx.app.close();
  ctx.cleanup();
}
