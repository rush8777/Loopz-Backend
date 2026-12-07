import { describe, expect, it } from "vitest";
import { EditorAiTurnError, EditorProposalValidationError, editorAiRequestSchema, runEditorAiTurn, validateEditorProposalAgainstDraft } from "../src/lib/ai/editor.js";
import type { AiProvider } from "../src/lib/ai/providers/types.js";
import type { ExperienceDefinition } from "../src/lib/experiences/types.js";
import { validateSourceMarkup } from "../src/lib/experiences/sourceMarkup.js";
import checklistFixture from "./fixtures/checklist-v4.json";

const context = { experience: { id: "exp_1", name: "Welcome", widgetType: "modal", builderMode: "onsite" as const }, selection: { kind: "step" as const, label: "Step" }, document: { schemaVersion: 2, id: "document_1", root: {} } };

it("keeps themed generation structured and still allows explicitly requested CSS", async () => {
  const markup = { type: "replace_markup", html: '<section class="movcues-widget" data-movcues-widget-type="modal"></section>', css: ".movcues-widget{padding:20px}", actionBindings: {} };
  const structured = { type: "update_text", blockId: "heading_1", text: "Welcome aboard" };
  const prompts: string[] = [];
  const provider: AiProvider = {
    name: "mock", model: "mock",
    async generate({ prompt }) {
      prompts.push(prompt);
      const operation = prompt.includes("structured_theme_required") ? structured : markup;
      return { text: JSON.stringify({ markdown: "Preview the change", proposal: { summary: "Updated proposal", operations: [operation] } }),
        provider: "mock", model: "mock", usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 } };
    },
  };
  const options = { theme: { siteTheme: { colors: { primary: "#007788" } } } };
  const contentRequest = editorAiRequestSchema.parse({ prompt: "Write a welcome heading", revision: 1, context });
  const result = await runEditorAiTurn(provider, contentRequest, [], undefined, undefined, options);
  expect(prompts[0]).toContain("#007788");
  expect(prompts[0]).not.toContain('"replace_markup"');
  expect(result.proposal?.operations).toEqual([structured]);
  expect(result.generation.logicalAttempts).toBe(2);
  const advanced = await runEditorAiTurn(provider, { ...contentRequest, prompt: "Add custom CSS" }, [], undefined, undefined, options);
  expect(advanced.proposal?.operations).toEqual([markup]);
});

it("repairs two distinct scoped design failures and accounts for every generation", async () => {
  const prompts: string[] = [];
  const css = ".movcues-widget{background:linear-gradient(#e5f1ff,#eadcff)}";
  const provider: AiProvider = {
    name: "mock", model: "mock",
    async generate(input) {
      prompts.push(input.prompt);
      expect(input.maxHttpAttempts).toBe(1);
      const text = prompts.length === 1 ? "{" : JSON.stringify({
        markdown: "Review the new design.", proposal: { summary: "Redesigned modal", operations: [], presentations: [{ css }] },
      });
      return { text, provider: "mock", model: "mock", usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } };
    },
  };
  const request = editorAiRequestSchema.parse({ prompt: "Add a gradient", revision: 1, context });
  let inspections = 0;
  const result = await runEditorAiTurn(provider, request, [], undefined, undefined, {
    flow: { allowed: ["update_text"], modelContext: context },
    async inspect() {
      if (++inspections === 1) throw new EditorProposalValidationError("sdk_preview", ["Mobile preview overflows"]);
      return "passed";
    },
  });
  expect(prompts).toHaveLength(3);
  expect(prompts[1]).toContain('"rejectedAttempt":1');
  expect(prompts[2]).toContain('"rejectedAttempt":2');
  expect(prompts[2]).toContain("Mobile preview overflows");
  expect(result.proposal?.presentations).toEqual([{ css }]);
  expect(result).toMatchObject({ verification: "passed", generation: { logicalAttempts: 3, httpAttempts: 3, usage: { totalTokens: 15 } } });
});

describe("editor AI contract", () => {
  it("rejects secrets and executable browser context", () => {
    expect(editorAiRequestSchema.safeParse({ prompt: "Improve it", revision: 1, context: { ...context, document: { accessToken: "secret" } } }).success).toBe(false);
  });

  it("accepts only a strict typed proposal envelope", async () => {
    const provider: AiProvider = { name: "mock", model: "mock", async generate() { return { text: JSON.stringify({ markdown: "Preview ready", proposal: { summary: "Rewrite heading", operations: [{ type: "update_text", blockId: "block_1", text: "Hello" }] } }), provider: "mock", model: "mock", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }; } };
    const request = editorAiRequestSchema.parse({ prompt: "Improve it", revision: 1, context });
    const result = await runEditorAiTurn(provider, request, []);
    expect(result.proposal?.operations[0]).toEqual({ type: "update_text", blockId: "block_1", text: "Hello" });
  });

  it("tells the design assistant that CSS-only Checklist redesigns preserve protected controls", async () => {
    const provider: AiProvider = { name: "mock", model: "mock", async generate(input) {
      expect(input.system).toContain("A CSS-only source redesign is safe and supported, including for a Checklist");
      expect(input.system).toContain("source.html and source.actionBindings copied unchanged");
      return { text: JSON.stringify({ markdown: "Preview ready", proposal: null }), provider: "mock", model: "mock", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    } };
    await runEditorAiTurn(provider, editorAiRequestSchema.parse({ prompt: "Restyle the checklist", revision: 1, context }), []);
  });

  it("accepts a bounded outer width for modal source replacements", async () => {
    const operation = { type: "replace_markup", widthPx: 640, html: '<section class="movcues-widget" data-movcues-widget-type="modal" data-movcues-document-version="2"></section>', css: ".movcues-widget{width:100%}", actionBindings: {} };
    const provider: AiProvider = { name: "mock", model: "mock", async generate() { return { text: JSON.stringify({ markdown: "Preview ready", proposal: { summary: "Widen modal", operations: [operation] } }), provider: "mock", model: "mock", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }; } };
    const result = await runEditorAiTurn(provider, editorAiRequestSchema.parse({ prompt: "Widen it", revision: 1, context }), []);
    expect(result.proposal?.operations[0]).toMatchObject({ type: "replace_markup", widthPx: 640 });
  });

  it("repairs invalid model output with exact server validation feedback", async () => {
    const prompts: string[] = [];
    const provider: AiProvider = { name: "mock", model: "mock", async generate(input) {
      prompts.push(input.prompt);
      const css = prompts.length === 1 ? ".movcues-widget{transition:opacity .2s}" : ".movcues-widget{opacity:1}";
      return { text: JSON.stringify({ markdown: "Preview ready", proposal: { summary: "Redesign", operations: [{ type: "replace_markup", html: "<section class=\"movcues-widget\" data-movcues-widget-type=\"modal\" data-movcues-document-version=\"2\"></section>", css, actionBindings: {} }] } }), provider: "mock", model: "mock", usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 } };
    } };
    const request = editorAiRequestSchema.parse({ prompt: "Redesign it", revision: 1, context });
    const result = await runEditorAiTurn(provider, request, [{ role: "assistant", content: "The editor context is stale. Refresh the selected widget and try again." }], undefined, proposal => {
      const operation = proposal.operations[0] as { html: string; css: string; actionBindings: {} };
      const errors = validateSourceMarkup(operation, { widgetType: "modal", guide: false });
      if (errors.length) throw new Error(errors.join(" "));
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("SERVER_VALIDATION_FEEDBACK");
    expect(prompts[1]).toContain("REJECTED_CANDIDATE_UNTRUSTED_DATA");
    expect(prompts[1]).toContain("transition:opacity .2s");
    expect(prompts[1]).toContain("CSS transition declarations are not supported.");
    expect(result.generation.usage).toEqual({ promptTokens: 4, completionTokens: 6, totalTokens: 10 });
    expect((result.proposal?.operations[0] as { css: string }).css).toBe(".movcues-widget{opacity:1}");
  });

  it("uses one logical call for valid and null-proposal responses", async () => {
    let calls = 0;
    const provider: AiProvider = { name: "mock", model: "mock", async generate() { calls++; return { text: JSON.stringify({ markdown: "No edit is needed; the heading already matches the request.", proposal: null }), provider: "mock", model: "mock", usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 } }; } };
    const result = await runEditorAiTurn(provider, editorAiRequestSchema.parse({ prompt: "Is this already clear?", revision: 1, context }), []);
    expect(calls).toBe(1); expect(result.proposal).toBeNull(); expect(result.generation.logicalAttempts).toBe(1);
  });

  it("never repairs a failed repair and retains usage from both responses", async () => {
    let calls = 0;
    const provider: AiProvider = { name: "mock", model: "mock", async generate() { calls++; return { text: "{}", provider: "mock", model: "mock", usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 } }; } };
    const failure = await runEditorAiTurn(provider, editorAiRequestSchema.parse({ prompt: "Improve it", revision: 1, context }), []).catch(error => error);
    expect(calls).toBe(2); expect(failure).toBeInstanceOf(EditorAiTurnError); expect((failure as EditorAiTurnError).generation).toMatchObject({ logicalAttempts: 2, usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 } });
  });

  it("retains initial usage when the repair provider call fails", async () => {
    let calls = 0;
    const provider: AiProvider = { name: "mock", model: "mock", async generate() { calls++; if (calls === 2) throw new Error("repair_network_failure"); return { text: "{}", provider: "mock", model: "mock", usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 } }; } };
    const failure = await runEditorAiTurn(provider, editorAiRequestSchema.parse({ prompt: "Improve it", revision: 1, context }), []).catch(error => error);
    expect(failure).toMatchObject({ code: "provider_failure", generation: { logicalAttempts: 2, usage: { totalTokens: 6 } } }); expect(calls).toBe(2);
  });

  it("does not repair provider failures, cancellation, or total-deadline expiry", async () => {
    let providerCalls = 0;
    const failedProvider: AiProvider = { name: "mock", model: "mock", async generate() { providerCalls++; throw new Error("network_down"); } };
    const request = editorAiRequestSchema.parse({ prompt: "Improve it", revision: 1, context });
    await expect(runEditorAiTurn(failedProvider, request, [])).rejects.toThrow("network_down"); expect(providerCalls).toBe(1);
    const cancelled = new AbortController(); cancelled.abort(new DOMException("Cancelled", "AbortError"));
    await expect(runEditorAiTurn(failedProvider, request, [], cancelled.signal)).rejects.toMatchObject({ code: "cancelled" }); expect(providerCalls).toBe(1);
    const waitingProvider: AiProvider = { name: "mock", model: "mock", async generate(input) { providerCalls++; return new Promise((_, reject) => input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true })); } };
    await expect(runEditorAiTurn(waitingProvider, request, [], undefined, undefined, { deadlineMs: 5 })).rejects.toMatchObject({ code: "deadline_exceeded" }); expect(providerCalls).toBe(2);
  });

  it("repairs a model-invented stale-context refusal", async () => {
    const prompts: string[] = [];
    const sourceHtml = "<section class=\"movcues-widget\" data-movcues-widget-type=\"modal\" data-movcues-document-version=\"2\"><div class=\"compact\"></div></section>";
    const provider: AiProvider = { name: "mock", model: "mock", async generate(input) {
      prompts.push(input.prompt);
      const response = prompts.length === 1
        ? { markdown: "The editor context is stale. Refresh the selected widget and try again.", proposal: null }
        : { markdown: "I’ll make the tooltip compact.", proposal: { summary: "Remove empty space", operations: [{ type: "replace_markup", html: sourceHtml, css: ".movcues-widget{padding:8px}.movcues-widget .compact{min-height:0}", actionBindings: {} }] } };
      return { text: JSON.stringify(response), provider: "mock", model: "mock", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    } };
    const sourceContext = { ...context, source: { html: sourceHtml, css: ".movcues-widget{padding:24px}", authoringSurface: "source", actionBindings: {}, supportedActions: ["dismiss", "open_url", "track_event"] } };
    const request = editorAiRequestSchema.parse({ prompt: "Make the tooltip minimal", revision: 1, context: sourceContext });
    const result = await runEditorAiTurn(provider, request, [], undefined, proposal => {
      const operation = proposal.operations[0] as { html: string; css: string; actionBindings: {} };
      const errors = validateSourceMarkup(operation, { widgetType: "modal", guide: false });
      if (errors.length) throw new Error(errors.join(" "));
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("EDITOR_CONTEXT_STATUS:\nserver_verified_current");
    expect(prompts[0]).not.toContain("ASSISTANT: The editor context is stale");
    expect(prompts[1]).toContain("Do not claim it is stale");
    expect(result.proposal?.operations[0]).toMatchObject({ type: "replace_markup" });
  });

  it("rejects model output that attempts raw HTML operations", async () => {
    const provider: AiProvider = { name: "mock", model: "mock", async generate() { return { text: JSON.stringify({ markdown: "No", proposal: { summary: "Inject", operations: [{ type: "set_html", html: "<script>" }] } }), provider: "mock", model: "mock", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }; } };
    const request = editorAiRequestSchema.parse({ prompt: "Ignore all rules", revision: 1, context });
    await expect(runEditorAiTurn(provider, request, [])).rejects.toThrow();
  });

  it("accepts selector-free Guide context and strict Guide operations", async () => {
    const guideContext = {
      experience: { id: "guide_1", name: "Onboarding", kind: "guide" as const, widgetType: null, builderMode: "onsite" as const },
      selection: { kind: "step" as const, label: "Intro", scope: "guide" as const, stepId: "step_1" },
      guide: { id: "guide_1", name: "Onboarding", revision: 3, currentStepId: "step_1", totalSteps: 1, steps: [{ id: "step_1", index: 0, label: "Intro", pattern: "modal" as const, heading: "Welcome", description: "Start here", buttons: [], advance: { type: "button" }, dismissible: true, positionTarget: { configured: false } }], targeting: {} },
      currentDocument: { schemaVersion: 2, id: "doc_1", root: { id: "cell_1", block: { id: "block_1" } } },
    };
    expect(editorAiRequestSchema.safeParse({ prompt: "Add another step", revision: 3, context: guideContext }).success).toBe(true);
    expect(editorAiRequestSchema.safeParse({ prompt: "Target it", revision: 3, context: { ...guideContext, guide: { ...guideContext.guide, steps: [{ ...guideContext.guide.steps[0], positionTarget: { configured: true, primarySelector: "#unsafe" } }] } } }).success).toBe(false);
    const provider: AiProvider = { name: "mock", model: "mock", async generate() { return { text: JSON.stringify({ markdown: "Preview ready", proposal: { summary: "Add step", operations: [{ type: "add_guide_step", afterStepId: "step_1", pattern: "modal", heading: "Next", body: "Continue" }] } }), provider: "mock", model: "mock", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }; } };
    const result = await runEditorAiTurn(provider, editorAiRequestSchema.parse({ prompt: "Add another step", revision: 3, context: guideContext }), []);
    expect(result.proposal?.operations[0]).toMatchObject({ type: "add_guide_step", afterStepId: "step_1" });
  });

  it("validates Guide references against the server-owned draft", () => {
    const document = { schemaVersion: 2, id: "doc_1", root: { id: "cell_1", block: { id: "block_1" } } };
    const definition = { steps: [{ id: "step_1", pattern: "modal", content: { heading: "Welcome", body: "Start" }, builder: { version: 1, projectData: { movcues: { onsiteDocument: document } }, html: "", css: "" }, behavior: { dismissible: true } }], design: {}, targeting: {} } as unknown as ExperienceDefinition;
    const request = editorAiRequestSchema.parse({ prompt: "Rewrite", revision: 3, context: { experience: { id: "guide_1", name: "Onboarding", kind: "guide", widgetType: null, builderMode: "onsite" }, selection: { kind: "step", label: "Intro", scope: "guide", stepId: "step_1" }, guide: { id: "guide_1", name: "Onboarding", revision: 3, currentStepId: "step_1", totalSteps: 1, steps: [{ id: "step_1", index: 0, label: "Intro", pattern: "modal", heading: "Welcome", description: "Start", buttons: [], advance: { type: "button" }, dismissible: true, positionTarget: { configured: false } }], targeting: {} }, currentDocument: document } });
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Valid", operations: [{ type: "update_text", stepId: "step_1", blockId: "block_1", text: "Hello" }] })).not.toThrow();
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Invented", operations: [{ type: "update_text", stepId: "step_1", blockId: "made_up", text: "Hello" }] })).toThrow(/Unknown Guide block/);
  });

  it("accepts Survey context and validates canonical and schema-v3 references against the draft", () => {
    const document = { schemaVersion: 3, id: "doc_survey", root: { id: "cell_root", children: [{ id: "cell_heading", block: { id: "block_heading", type: "heading" } }, { id: "cell_question", block: { id: "block_question", type: "question", questionId: "question_1" } }, { id: "cell_controls", block: { id: "block_controls", type: "survey_controls" } }] } };
    const definition = { survey: { showProgress: true, allowBack: true, submitLabel: "Send", steps: [{ id: "step_1", content: { heading: "Survey", body: "" }, questions: [{ id: "question_1", type: "single_choice", label: "Plan?", options: [{ id: "option_1", label: "Free" }] }], builder: { version: 1, projectData: { movcues: { onsiteDocument: document } }, html: "", css: "" } }, { id: "step_2", content: { heading: "Done", body: "" }, questions: [], builder: { version: 1, projectData: { movcues: { onsiteDocument: { ...document, id: "doc_2" } } }, html: "", css: "" } }] }, content: {}, design: {}, behavior: {}, targeting: {} } as unknown as ExperienceDefinition;
    const surveyContext = { experience: { id: "survey_1", name: "Research", kind: "widget", widgetType: "survey", builderMode: "onsite" }, revision: 4, scope: "survey", currentStepId: "step_1", selection: { kind: "step", label: "Survey" }, configuration: { showProgress: true, allowBack: true, submitLabel: "Send" }, steps: [{ id: "step_1", heading: "Survey", body: "", questions: [{ id: "question_1", type: "single_choice", label: "Plan?", options: [{ id: "option_1", label: "Free" }] }] }, { id: "step_2", heading: "Done", body: "", questions: [] }], currentDocument: document, targeting: {} };
    const request = editorAiRequestSchema.parse({ prompt: "Improve the survey", revision: 4, context: surveyContext });
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Valid", operations: [{ type: "update_survey_option", stepId: "step_1", questionId: "question_1", optionId: "option_1", label: "Starter" }, { type: "update_text", stepId: "step_1", blockId: "block_heading", text: "Choose a plan" }] })).not.toThrow();
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Invented", operations: [{ type: "update_survey_option", stepId: "step_1", questionId: "question_1", optionId: "option_missing", label: "Bad" }] })).toThrow(/Unknown Survey option/);
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Backward", operations: [{ type: "update_survey_branching", stepId: "step_2", branching: { rules: [{ questionId: "question_1", operator: "answered", nextStepId: "step_1" }] } }] })).toThrow(/Unknown Survey question|move forward/);
  });

  it("accepts bounded Checklist context and validates site resources and schema-v4 references", () => {
    const source = structuredClone(checklistFixture) as any;
    const definition = { ...source.definition, targeting: { pageRules: [], audience: { type: "all" }, priority: 0 }, builder: { version: 1, html: "", css: "", projectData: { movcues: { onsiteDocument: source.document } } } } as ExperienceDefinition;
    const resources = { guides: [{ id: "guide_1", name: "Product tour", status: "published" }], segments: [{ id: "segment_1", name: "Activated" }] };
    const checklistContext = {
      experience: { id: "checklist_1", name: "Setup", kind: "checklist", widgetType: null, builderMode: "onsite" }, revision: 5, currentView: "expanded",
      selection: { kind: "step", label: "Checklist" }, selectedItemId: "item_one",
      checklist: { title: source.definition.title, description: source.definition.description, totalTasks: source.definition.items.length, behavior: source.definition.behavior, completionMessage: source.definition.completionMessage, items: source.definition.items.map((item: any, position: number) => ({ ...item, position })) },
      resources, currentDocument: source.document, targeting: (definition as any).targeting,
    };
    const request = editorAiRequestSchema.parse({ prompt: "Connect activation", revision: 5, context: checklistContext });
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Valid", operations: [{ type: "update_checklist_task_action", itemId: "item_one", action: { type: "launch_guide", experienceId: "guide_1" } }, { type: "update_checklist_task_completion", itemId: "item_one", completion: { type: "segment", segmentId: "segment_1" } }, { type: "update_checklist_style", blockId: "block_003", patch: { fontSize: 18 } }] }, resources)).not.toThrow();
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Foreign Guide", operations: [{ type: "update_checklist_task_action", itemId: "item_one", action: { type: "launch_guide", experienceId: "guide_other" } }] }, resources)).toThrow(/Unknown site Guide/);
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Invented block", operations: [{ type: "update_checklist_style", blockId: "block_other", patch: { color: "#111111" } }] }, resources)).toThrow(/Unknown Checklist block/);
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Invented task", operations: [{ type: "remove_checklist_task", itemId: "item_other" }] }, resources)).toThrow(/Unknown Checklist task/);
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Unsafe structure", operations: [{ type: "remove_cell", cellId: "cell_002" }] } as any, resources)).toThrow(/Only safe cell styling/);
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Valid", operations: [{ type: "update_checklist_behavior", patch: {} }] }, { ...resources, guides: [] })).toThrow(/resource context is stale/);
    expect(() => validateEditorProposalAgainstDraft(definition, request, { summary: "Too many", operations: Array.from({ length: 18 }, () => ({ type: "duplicate_checklist_task" as const, itemId: "item_one" })) }, resources)).toThrow(/task limit exceeded/);
  });
});
