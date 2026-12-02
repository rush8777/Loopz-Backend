import { createTestApp, signup } from "../tests/helpers.ts";
import { processKnowledgeJob } from "../src/lib/knowledge/jobs.ts";
import { geoAgentConfig } from "../src/lib/geoAgent/config.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (process.env.NODE_ENV !== "test" || !process.argv[2]) {
  throw new Error("Run with NODE_ENV=test and pass the baseline backend checkout directory.");
}
const baseline = pathToFileURL(resolve(process.argv[2], "src/lib/geoAgent/answer.ts"));
const { answerFromKnowledge: original } = await import(baseline.href);
import { answerFromKnowledge as updated } from "../src/lib/geoAgent/answer.ts";

const ctx = await createTestApp({ aiProvider: null, knowledgeEmbedder: null });
try {
  const owner = await signup(ctx.app);
  const headers = { authorization: "Bearer " + owner.accessToken };
  const site = (await ctx.app.inject({ url: "/auth/onboarding", headers })).json().site;
  const addr = `/orgs/${owner.org.id}/sites/${site.id}/knowledge/sources`;
  let sourceIds = [];
  for (const [title, content] of [
    ["Two-factor authentication", "1. Open Settings.\n2. Select Security.\n3. Find Two-factor authentication."],
    ["Invoice export", "Export invoices from the Billing tab."],
  ]) {
    const response = await ctx.app.inject({ url: addr, headers, method: "POST", payload: {
      type: "manual", visibility: "public", name: title, config: { title, content },
    }});
    sourceIds.push(response.json().source.id);
    await processKnowledgeJob(ctx.db, null, new AbortController().signal);
  }
  const config = geoAgentConfig.parse({ schemaVersion: 1, appearance: { name: "Geo" }, sourceIds });
  const scope = { orgId: owner.org.id, siteId: site.id };
  const element = { id: "filter", role: "combobox", category: "Controls", label: "Project filter", description: "", readable: true, selectors: [] };
  const definition = { schemaVersion: 1, description: "", mode: "curated", liveEnabled: true, audience: "all", staleDays: 30, skillIds: [], elements: [] };
  const control = { id: "security-link", role: "link", category: "Navigation", label: "Security", description: "", readable: true, selectors: [], destination: "/security" };
  const from = { name:"Dashboard", id: "start", revision: "r1", route: "/dashboard", definition: { ...definition, elements: [control] } };
  const to = { name:"Two-factor authentication", id: "security", revision: "r1", route: "/security", definition };
  let selects = 0;
  const countedDb = new Proxy(ctx.db, {get(target, key) { const value = Reflect.get(target,key,target); if (key === "select") return (...args) => { selects++; return value.apply(target,args); }; return typeof value === "function" ? value.bind(target) : value; }});
  const common = { db: countedDb, scope, config, history: [], embedder: null, publicOnly: true, signal: new AbortController().signal, onDelta() {},
    provider: { name: "mock", model: "fixture", async generate() {
      return { text: JSON.stringify({ lines: ["Export invoices from the Billing tab. [[K1]]"] }), provider: "mock", model: "fixture",
        usage: { totalTokens: 12, promptTokens: 8, completionTokens: 4 } };
    } } };
  const cases = {
    state: { question: "Is the project filter open?", interfaceContext: { name: "Projects", definition: { ...definition, elements:[element] },
      observation: [{ id: "filter", expanded: true }] } },
    ordinary: { question: "How do I export invoices?" },
    completeRoute: { question: "Where is two factor authentication?", navigation: { source: from.id,
      graph: { pages: [from, to], edges: new Map([[from.id, [{ from, to, control }]]]) } } },
    incompleteRoute: { question: "Where is two factor authentication?", navigation: { source: from.id,
      graph: { pages: [from, to], edges: new Map() } } },
  };
  for (const [name, opts] of Object.entries(cases)) {
    for (const [version, answer] of [["baseline", original], ["adaptive", updated]]) {
      const samples = [];
      let last;
      for (let n=0;n<60;n++) {
        const start=performance.now();
        selects = 0;
        last=await answer({ ...common, ...opts });
        if (n>=10) samples.push(performance.now()-start);
      }
      samples.sort((a,b)=>a-b);
      console.log(JSON.stringify({name,version,p50Ms:samples[24].toFixed(3),p95Ms:samples[47].toFixed(3),
        queries:selects,answerCalls:last.reasoning.providerCalls, embeddingCalls:last.reasoning.embeddingCalls, retrievalRounds:last.reasoning.retrievalRounds, message:last.message}));
    }
  }
} finally {await ctx.app.close();ctx.cleanup();}
