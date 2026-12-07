// Test-only HTTP service. Always creates its own temporary database and binds loopback.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { scriptedGeoTurn } from './geo-model.js';
import { env } from '../../src/config.js';
import { buildApp } from '../../src/app.js';
import type { AiProvider } from '../../src/lib/ai/providers/types.js';
import { createDb, closeDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { checklistStates, checklistItemCompletions, surveyResponses, experienceEvents, experienceImpressions, experienceEditorSessions } from '../../src/db/schema.js';
if (env.NODE_ENV !== 'test') throw new Error('The isolated builder fixture requires NODE_ENV=test');
const directory = mkdtempSync(join(tmpdir(), 'movcues-builder-integration-'));
const db = createDb(`file:${join(directory, 'test.db')}`);
await runMigrations(db);
const guideCaptureProvider: AiProvider = {
  name: "mock", model: "guide-capture-integration",
  async generate({ prompt }) {
    const { captured } = JSON.parse(prompt) as { captured: Array<{ id: string }> };
    if (captured.length !== 4) throw new Error("The integration journey expects four targets");
    const [navigation, heading, create, finish] = captured;
    const modal = { pattern: "modal", targetId: null, purpose: "Explain the journey", body: "Follow these steps to create a project.", delayMs: 0, missingTarget: null, advance: { type: "button" } };
    const tooltip = { ...modal, pattern: "anchored_card", purpose: "Show the captured control", missingTarget: { action: "wait", timeoutMs: 5000 } };
    return {
      text: JSON.stringify({ steps: [
        { ...modal, heading: "Welcome to your project tour" },
        { ...tooltip, heading: "Open Features", targetId: navigation.id, advance: { type: "route", targetId: heading.id } },
        { ...tooltip, heading: "Project details", targetId: heading.id },
        { ...tooltip, heading: "Create a project", targetId: create.id, advance: { type: "route", targetId: finish.id } },
        { ...tooltip, heading: "Finish the website task", targetId: finish.id, advance: { type: "unconfigured", reason: "Confirm an application event for project creation." } },
        { ...modal, heading: "Your project is ready" },
      ] }),
      provider: "mock", model: this.model, usage: { promptTokens: 50, completionTokens: 100, totalTokens: 150 },
    };
  },
};
const geoProvider: AiProvider = {
  name: "mock", model: "geo-agent-integration",
  async generate() { throw new Error("Expected the native Geo tool protocol"); },
  agentTurn: scriptedGeoTurn,
};
const flowProvider: AiProvider = {
  name: "mock", model: "flow-composition-integration",
  async generate({ prompt }) {
    const input = JSON.parse(prompt.split("EDITOR_CONTEXT:\n")[1].split("\n\nCURRENT_DRAFT_REVISION:")[0]);
    const request = prompt.split("\n\nUSER_REQUEST:\n")[1];
    if (request.startsWith("Provider failure")) throw new Error("Scripted provider failure");
    if (request.startsWith("Slow")) await new Promise(resolve => setTimeout(resolve, 650));
    const targets = input.stepDocuments ?? [{ stepId: input.selection.stepId, document: input.document ?? input.currentDocument }];
    const operations = targets.flatMap(({ stepId, document }: { stepId?: string; document: { root: any } }, index: number) => {
      const find = (cell: any): any => cell?.block?.type === "heading" ? cell : cell?.children?.map(find).find(Boolean);
      const heading = find(document.root);
      const target = stepId ? { stepId } : {};
      if (request.startsWith("Invalid")) return [{ type: "update_text", ...target, stepId: stepId ? "wrong-step" : undefined, blockId: "invalid-block", text: "Rejected" }];
      if (request.startsWith("Second") && !JSON.stringify(document).includes("Launch your workspace")) throw new Error("Expected the latest applied composition");
      return [
        { type: "update_text", ...target, blockId: heading.block.id, text: request.startsWith("Second") ? "Your next workspace" : targets.length > 1 ? `Flow design ${index + 1}` : "Launch your workspace" },
        { type: "update_block", ...target, blockId: heading.block.id, patch: { fontSize: 34, color: "#532281" } },
        { type: "update_cell", ...target, cellId: document.root.id, patch: { gap: 28, style: { background: "#e7d3ff" } } },
        ...(stepId || request.startsWith("Second") ? [] : [{ type: "insert_block", ...target, targetCellId: heading.id, position: "before", blockType: "image", src: "http://127.0.0.1:4179/tests/integration/flow-art.svg", alt: "Workspace illustration" }]),
      ];
    });
    return { text: JSON.stringify({ markdown: "The design is ready to review.", proposal: { summary: "Updated typography, colour and spacing.", operations } }),
      provider: this.name, model: this.model, usage: { promptTokens: 60, completionTokens: 70, totalTokens: 130 } };
  },
};
const app = await buildApp(db, env.GUIDE_CAPTURE_ENABLED ? { aiProvider: guideCaptureProvider }
  : process.env.GEO_AGENT_INTEGRATION === "true" ? { aiProvider: geoProvider, knowledgeEmbedder: null }
  : process.env.FLOW_AI_INTEGRATION === "true" ? { aiProvider: flowProvider } : {});
app.get('/__test__/ready', async () => ({ isolated: true }));
app.get('/__test__/analytics/:experienceId', async request => {
  const { experienceId } = request.params as { experienceId: string };
  return { responses: await db.select().from(surveyResponses).where(eq(surveyResponses.experienceId, experienceId)), events: await db.select().from(experienceEvents).where(eq(experienceEvents.experienceId, experienceId)), impressions: await db.select().from(experienceImpressions).where(eq(experienceImpressions.experienceId, experienceId)) };
});
app.get('/__test__/checklist/:experienceId',async request=>{
 const {experienceId}=request.params as {experienceId:string};const states=await db.select().from(checklistStates).where(eq(checklistStates.experienceId,experienceId));
 const completions=await db.select().from(checklistItemCompletions);return{states,completions:completions.filter(row=>states.some(state=>state.id===row.checklistStateId))};
});
app.post('/__test__/expire/:experienceId', async request => {
  const { experienceId } = request.params as { experienceId: string };
  await db.update(experienceEditorSessions).set({ expiresAt: new Date(0) }).where(eq(experienceEditorSessions.experienceId, experienceId));
  return { expired: true };
});
await app.listen({ host: '127.0.0.1', port: 4310 });
let closing = false;
async function close() { if (closing) return; closing = true; await app.close(); await closeDb(db); rmSync(directory, { recursive: true, force: true }); process.exit(0); }
process.on('SIGTERM', () => void close()); process.on('SIGINT', () => void close());
