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
    const payload = JSON.parse(prompt) as { captured?: Array<{ id: string }>; objective?: string; controls?: Array<{ ref: number; recorded: boolean }> };
    if (payload.objective && payload.controls) return {
      text: JSON.stringify({ kind: "draft", metadata: { name: "Find project features", description: "Open Features and locate project details.",
        intentExamples: ["Where are my project features?"], keywords: ["features"] },
        instructions: "Open Features and find the project details heading.", expectedOutcome: "Project details are visible.",
        inputs: [], handoff: [], controls: payload.controls.filter(control => control.recorded).map(control => control.ref) }),
      provider: "mock", model: this.model, usage: { promptTokens: 310, completionTokens: 92, totalTokens: 402 },
    };
    const captured = payload.captured ?? [];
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
let geoModelCalls = 0;
const geoProvider: AiProvider = {
  name: "mock", model: "geo-agent-integration",
  async generate({ prompt }) {
    const payload = JSON.parse(prompt);
    if (payload.purpose === "knowledge_action_semantics") {
      const chunks = payload.chunks.map(({ index, content }: { index: number; content: string }) => {
        const actions: object[] = [];
        const add = (quote: string, operation: string, entity: string, names: { label: string; kind: string }[], roles: string[], reveals: number[] = []) => {
          if (content.includes(quote)) actions.push({ quote, operation, entity, names, roles, reveals, status: "unconditional", risk: "low", preconditions: "", outcome: "" });
        };
        const trigger = 'For task completion, open "Select a trigger" and choose Task completed.';
        add(trigger, "open task event selector", "task completion trigger", [{ label: "Select a trigger", kind: "documented" }], ["combobox"], [1]);
        add(trigger, "select completion event", "task completion trigger", [{ label: "Task completed", kind: "documented" }], ["option"]);
        add("Report data is available as a downloadable file.", "download report", "report", [{ label: "Export report", kind: "alias" }], ["button"]);
        add("Click Export report.", "download report", "report", [{ label: "Export report", kind: "documented" }], ["button"]);
        return { index, actions };
      });
      return { text: JSON.stringify({ chunks }), provider: "mock", model: this.model, usage: { promptTokens: 120, completionTokens: 100, totalTokens: 220 } };
    }
    if (payload.purpose === "interface_description_verification") {
      return { text: JSON.stringify({ verdicts: payload.proposals.map((row: { control: number; evidence: number }) => ({
        control: row.control, evidence: row.evidence, accepted: true,
      })) }), provider: "mock", model: this.model, usage: { promptTokens: 80, completionTokens: 20, totalTokens: 100 } };
    }
    const { controls, evidence } = JSON.parse(prompt) as {
      controls: { n: number; label: string }[];
      evidence: { n: number; controls: number[]; text: string }[];
    };
    if (!Array.isArray(controls) || !Array.isArray(evidence)) throw new Error("Expected an interface enrichment batch");
    const suggestions = controls.flatMap(control => {
      const proof = evidence.find(row => row.controls.includes(control.n) && row.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").includes(control.label.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()));
      return proof ? [{ control: control.n, evidence: proof.n, description: proof.text,
        goals: control.label.includes("Invite member") ? ["Collaborate with a colleague", "Give teammates access"] : [] }] : [];
    });
    return { text: JSON.stringify({ suggestions }), provider: "mock", model: this.model,
      usage: { promptTokens: 200, completionTokens: 45, totalTokens: 245 } };
  },
  agentTurn(input) { geoModelCalls++; return scriptedGeoTurn(input); },
};
const flowProvider: AiProvider = {
  name: "mock", model: "flow-composition-integration",
  async generate({ prompt, image }) {
    const input = JSON.parse(prompt.split("EDITOR_CONTEXT:\n")[1].split("\n\nCURRENT_DRAFT_REVISION:")[0]);
    const request = prompt.split("\n\nUSER_REQUEST:\n")[1];
    if (request.startsWith("Provider failure")) throw new Error("Scripted provider failure");
    if (request.startsWith("Slow")) await new Promise(resolve => setTimeout(resolve, 650));
    const targets = input.stepDocuments ?? [{ stepId: input.selection.stepId, document: input.document ?? input.currentDocument }];
    const feedback = prompt.includes("SERVER_VALIDATION_FEEDBACK:") ? JSON.parse(prompt.split("SERVER_VALIDATION_FEEDBACK:\n").at(-1)!) : undefined;
    const premium = request.startsWith("Redesign this onboarding modal");
    const glass = request.startsWith("Create a translucent glass-style card");
    const checklist = input.experience.kind === "checklist";
    if (premium && image?.mimeType !== "image/png") throw new Error("Expected the attached reference image");
    if (request.startsWith("Second") && !input.currentPresentations[0]?.css?.includes("backdrop-filter:blur(12px)")) throw new Error("Expected the latest approved visual style");
    if (request.startsWith("Second") && (!JSON.stringify(input.document).includes("Launch your workspace today") || input.selection.kind !== "block")) {
      throw new Error("Expected the latest manual heading and its selected block");
    }
    if (premium && feedback?.rejectedAttempt === 1 && !feedback.issues.join(" ").includes("unsupported_css_property")) throw new Error("Expected the actual CSS diagnostic");
    if (premium && feedback?.rejectedAttempt === 2 && !feedback.issues.join(" ").includes("preview_overflow")) throw new Error("Expected the browser overflow diagnostic");
    const presentations = request.startsWith("Second") || request.startsWith("Invalid") ? [] : targets.map(({ stepId, document }: { stepId?: string; document: { root: { id: string } } }) => {
      const css = checklist
        ? ".movcues-widget{background:linear-gradient(135deg,#edf4ff,#eee7ff);box-shadow:0 12px 28px #19294522}.movcues-widget .movcues-checklist-progress-track{background:#c1a9f0}.movcues-widget [data-movcues-checklist-role=title]{font-weight:700}"
        : glass
          ? input.currentPresentations[0].css.replace("blur(12px)", "blur(18px)")
          : ".movcues-widget{background:linear-gradient(135deg,#e5f1ffdd,#eadcffaa);backdrop-filter:blur(12px);box-shadow:0 12px 28px #19294522}.movcues-widget [data-movcues-node-id=\"" + document.root.id + "\"]{border-radius:18px}@media (max-width: 480px){.movcues-widget [data-movcues-node-id=\"" + document.root.id + "\"]{gap:18px}}";
      const faulty = premium && !feedback ? ".movcues-widget{z-index:2}" : premium && feedback?.rejectedAttempt === 1 ? ".movcues-widget .movcues-cell{padding-left:900px}" : "";
      return { stepId, css: css + faulty };
    });
    const operations = glass || checklist ? [] : targets.flatMap(({ stepId, document }: { stepId?: string; document: { root: any } }, index: number) => {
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
    return { text: JSON.stringify({ markdown: premium && feedback?.rejectedAttempt === 2 ? "The design is ready to review after two repairs." : "The design is ready to review.", proposal: { summary: "Updated typography, colour and spacing.", operations, presentations } }),
      provider: this.name, model: this.model, usage: { promptTokens: 60, completionTokens: 70, totalTokens: 130 } };
  },
};
const app = await buildApp(db, env.GUIDE_CAPTURE_ENABLED ? { aiProvider: guideCaptureProvider }
  : process.env.GEO_AGENT_INTEGRATION === "true" ? { aiProvider: geoProvider, knowledgeEmbedder: null }
  : process.env.FLOW_AI_INTEGRATION === "true" ? { aiProvider: flowProvider } : {});
if (env.GEO_EXECUTION_ENABLED) {
  app.post('/__test__/execution-site/:siteId', async request => {
    env.GEO_EXECUTION_SITE_IDS.push((request.params as { siteId: string }).siteId);
    return { enabled: true };
  });
}
app.get('/__test__/geo-model-calls', async () => ({ calls: geoModelCalls }));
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
