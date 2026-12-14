import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { createTestApp, signup } from "./helpers.js";
import { interfacePages, knowledgeChunks, knowledgeDocuments, knowledgeSources } from "../src/db/schema.js";
import { processKnowledgeJob } from "../src/lib/knowledge/jobs.js";
import { enrichInterfaceDescriptions } from "../src/lib/interfaceKnowledge/enrichment.js";
import type { AiGenerateInput } from "../src/lib/ai/providers/types.js";
import type { InterfaceElement } from "../src/lib/interfaceKnowledge/contracts.js";
import { safeOrdinaryAction } from "../src/lib/knowledge/actionSemantics.js";

const fixtures = [
  { label: "Export report", parent: "Reports", doc: "Reports can be downloaded for offline analysis.", description: "Downloads a report for offline analysis.", metadata: true },
  { label: "Add integration", parent: "Integrations", doc: "Connect external data sources to your workspace.", description: "Connects an external data source to the workspace.", metadata: true },
  { label: "Settings", parent: "Workspace", doc: "Workspace preferences control membership notifications.", description: "Configures membership notifications for the workspace." },
  { label: "Settings", parent: "Billing", doc: "Billing preferences control invoice delivery.", description: "Configures how billing invoices are delivered." },
  { label: "Delete report", parent: "Reports", doc: "Delete report permanently removes the selected report.", description: "Permanently removes the selected report." },
  { label: "Save changes", parent: "Configuration", doc: "Save changes stores the current configuration.", description: "Stores the current configuration." },
  { label: "Publish workflow", parent: "Automation", doc: "Publish workflow makes a workflow visible only after review.", description: "Makes the workflow visible only after review." },
  { label: "Date range", parent: "Analytics", doc: "Analytics are filtered to the selected reporting period.", description: "Filters analytics to the selected reporting period." },
] as const;

it("retrieves and grounds distinct descriptions across eight controls without requiring label repetition", async () => {
  const embed = vi.fn(async (texts: string[]) => ({ vectors: texts.map(() => [1, 0, 0]), tokens: texts.length * 5 }));
  const embedder = { key: "scanner-fixture:3", dimensions: 3, embed };
  const ctx = await createTestApp({ knowledgeEmbedder: embedder });
  try {
    const owner = await signup(ctx.app);
    const headers = { authorization: `Bearer ${owner.accessToken}` };
    const site = (await ctx.app.inject({ url: "/auth/onboarding", headers })).json().site;
    const base = `/orgs/${owner.org.id}/sites/${site.id}/knowledge`;
    for (const [index, fixture] of fixtures.entries()) {
      // Distinct indexed chunks; some have no action metadata at all.
      const response = await ctx.app.inject({ method: "POST", url: base + "/sources", headers, payload: {
        type: "manual", visibility: "public", name: "Product section " + index, config: { title: fixture.parent, content: fixture.doc },
      } });
      expect(response.statusCode, response.body).toBe(201);
      const id = response.json().source.id;
      expect(await processKnowledgeJob(ctx.db, embedder, AbortSignal.timeout(4_000))).toBe(true);
      if ("metadata" in fixture) {
        const [doc] = await ctx.db.select().from(knowledgeDocuments).where(eq(knowledgeDocuments.sourceId, id));
        await ctx.db.update(knowledgeChunks).set({ actionSemantics: { version: 1, actions: [{
          operation: fixture.description, entity: fixture.parent, quote: fixture.doc, names: [{ label: fixture.label, kind: "alias" }],
          roles: ["button"], status: "unconditional", risk: index === 1 ? "consequential" : "low", preconditions: "", outcome: "", reveals: [],
        }] } }).where(eq(knowledgeChunks.documentId, doc.id));
      }
    }
    const created = await ctx.app.inject({ method: "POST", url: base + "/interface/pages", headers,
      payload: { name: "Product workspace", url: "https://example.test/overview" } });
    expect(created.statusCode, created.body).toBe(201);
    const [page] = await ctx.db.select().from(interfacePages).where(eq(interfacePages.id, created.json().page.id));
    const targets: InterfaceElement[] = fixtures.map((f, i) => ({ id: randomUUID(), label: f.label, parentLabel: f.parent, role: "button",
      category: "Controls", readable: true, description: "", selectors: [`[data-testid="control-${i}"]`] }));
    const draft = { ...page, draft: { ...page.draft, elements: targets } };
    const generate = vi.fn(async (input: AiGenerateInput) => {
      const payload = JSON.parse(input.prompt);
      if (payload.purpose === "interface_description_verification") {
        const verdicts = payload.proposals.map((row: { control: number; evidence: number; description: string }) => {
          const evidence = payload.evidence.find((proof: { n: number }) => proof.n === row.evidence);
          const fixture = fixtures[row.control - 1];
          return { control: row.control, evidence: row.evidence, accepted: evidence?.text === fixture.doc && row.description === fixture.description };
        });
        return { text: JSON.stringify({ verdicts }), provider: "mock" as const, model: "scanner-test", usage: { promptTokens: 500, completionTokens: 100, totalTokens: 600 } };
      }
      expect(input.prompt).not.toContain("data-testid");
      const suggestions = payload.controls.flatMap((control: { n: number }) => {
        const fixture = fixtures[control.n - 1];
        const evidence = payload.evidence.find((proof: { text: string; controls: number[] }) => proof.text === fixture.doc && proof.controls.includes(control.n));
        return evidence ? [{ control: control.n, evidence: evidence.n, description: fixture.description, goals: [] }] : [];
      });
      return { text: JSON.stringify({ suggestions }), provider: "mock" as const, model: "scanner-test", usage: { promptTokens: 600, completionTokens: 200, totalTokens: 800 } };
    });
    const provider = { name: "mock" as const, model: "scanner-test", generate };
    embed.mockClear();
    let usage = 0;
    const start = performance.now();
    const result = await enrichInterfaceDescriptions(ctx.db, provider, embedder, draft, targets, AbortSignal.timeout(16_000), tokens => { usage = tokens; });
    const observedEvidence = JSON.parse(generate.mock.calls[0]?.[0].prompt ?? "{}").evidence ?? [];
    const recall = fixtures.filter(fixture => observedEvidence.some((proof: { text: string }) => proof.text === fixture.doc)).length;
    process.stdout.write("eight-control scanner fixture " + JSON.stringify({ evidenceRecall: recall, suggestions: result.suggestions.length, uncertain: result.uncertain.length,
      modelCalls: generate.mock.calls.length, embeddingCalls: embed.mock.calls.length, tokens: usage, elapsedMs: Math.round(performance.now() - start) }) + "\n");
    expect(result.suggestions.map(item => item.description)).toEqual(fixtures.map(item => item.description));
    expect(result.uncertain).toEqual([]);
    expect(generate.mock.calls.length).toBeLessThanOrEqual(2);
    expect(embed.mock.calls.length).toBeLessThanOrEqual(5);
    const firstPrompt = JSON.parse(generate.mock.calls[0][0].prompt);
    expect(firstPrompt.evidence.some((e: { semantic?: { names: string[] } }) => e.semantic?.names.includes("Export report"))).toBe(true);
    expect(draft.active).toBeNull();
    const consequential = (await ctx.db.select().from(knowledgeChunks)).flatMap(row => row.actionSemantics?.actions ?? []).find(action => action.risk === "consequential");
    expect(consequential && safeOrdinaryAction(consequential)).toBe(false);

    // Same source references cannot license invented behavior. The verifier fails closed.
    generate.mockImplementation(async input => {
      const payload = JSON.parse(input.prompt);
      if (payload.purpose === "interface_description_verification") return {
        text: JSON.stringify({ verdicts: payload.proposals.map((row: { control: number; evidence: number }) => ({ control: row.control, evidence: row.evidence, accepted: false })) }),
        provider: "mock", model: "scanner-test", usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
      };
      const proof = payload.evidence.find((e: { text: string }) => e.text === fixtures[0].doc);
      return { text: JSON.stringify({ suggestions: [{ control: 1, evidence: proof.n, description: "Deletes all customer records.", goals: [] }] }),
        provider: "mock", model: "scanner-test", usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } };
    });
    const unsafe = await enrichInterfaceDescriptions(ctx.db, provider, embedder, draft, [targets[0]], AbortSignal.timeout(16_000), () => {});
    expect(unsafe.suggestions).toEqual([]);
    expect(unsafe.diagnostics).toEqual([{ id: targets[0].id, reason: "grounding_rejected" }]);
    // Contradictory indexed source metadata must block a positive assertion.
    const conflictQuote = "Report downloads are not available.";
    const conflict = await ctx.app.inject({ method: "POST", url: base + "/sources", headers, payload: {
      type: "manual", visibility: "public", name: "Report restrictions", config: { title: "Reports", content: conflictQuote },
    } });
    expect(conflict.statusCode).toBe(201);
    const conflictId = conflict.json().source.id;
    await processKnowledgeJob(ctx.db, embedder, AbortSignal.timeout(4_000));
    const [conflictDoc] = await ctx.db.select().from(knowledgeDocuments).where(eq(knowledgeDocuments.sourceId, conflictId));
    await ctx.db.update(knowledgeChunks).set({ actionSemantics: { version: 1, actions: [{
      operation: fixtures[0].description, entity: fixtures[0].parent, quote: conflictQuote, names: [{ label: fixtures[0].label, kind: "alias" }],
      roles: ["button"], status: "prohibited", risk: "low", preconditions: "", outcome: "", reveals: [],
    }] } }).where(eq(knowledgeChunks.documentId, conflictDoc.id));
    generate.mockImplementation(async input => {
      const payload = JSON.parse(input.prompt);
      const proof = payload.evidence.find((e: { text: string }) => e.text === fixtures[0].doc);
      return { text: JSON.stringify({ suggestions: [{ control: 1, evidence: proof.n, description: fixtures[0].description, goals: [] }] }),
        provider: "mock", model: "scanner-test", usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } };
    });
    const contradictory = await enrichInterfaceDescriptions(ctx.db, provider, embedder, draft, [targets[0]], AbortSignal.timeout(16_000), () => {});
    expect(contradictory.suggestions).toEqual([]);
    expect(contradictory.diagnostics[0].reason).toBe("conflicting_evidence");
    await ctx.db.update(knowledgeSources).set({ enabled: false }).where(eq(knowledgeSources.id, conflictId));
    // Revocation during generation invalidates the retrieved source before a suggestion is returned.
    generate.mockImplementation(async input => {
      const payload = JSON.parse(input.prompt);
      if (payload.purpose === "interface_description_verification") {
        await ctx.db.update(knowledgeSources).set({ enabled: false }).where(eq(knowledgeSources.siteId, site.id));
        return { text: JSON.stringify({ verdicts: payload.proposals.map((row: { control: number; evidence: number }) => ({ control: row.control, evidence: row.evidence, accepted: true })) }),
          provider: "mock", model: "scanner-test", usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } };
      }
      const proof = payload.evidence.find((e: { text: string }) => e.text === fixtures[0].doc);
      return { text: JSON.stringify({ suggestions: [{ control: 1, evidence: proof.n, description: fixtures[0].description, goals: [] }] }),
        provider: "mock", model: "scanner-test", usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 } };
    });
    const revoked = await enrichInterfaceDescriptions(ctx.db, provider, embedder, draft, [targets[0]], AbortSignal.timeout(16_000), () => {});
    expect(revoked.suggestions).toEqual([]);
    expect(revoked.diagnostics[0].reason).toBe("grounding_rejected");
    const queued = await ctx.app.inject({ method: "POST", url: base + "/sources", headers, payload: {
      type: "manual", visibility: "public", name: "Pending docs", config: { title: "Reports", content: fixtures[0].doc },
    } });
    expect(queued.statusCode).toBe(201);
    generate.mockClear();
    const notIndexed = await enrichInterfaceDescriptions(ctx.db, provider, null, draft, [targets[0]], AbortSignal.timeout(16_000), () => {});
    expect(notIndexed.diagnostics).toEqual([{ id: targets[0].id, reason: "knowledge_not_indexed" }]);
    expect(generate).not.toHaveBeenCalled();
  } finally { await ctx.app.close(); ctx.cleanup(); }
}, 30_000);
