import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/client.js";
import type { AiAgentInput, AiProvider } from "../src/lib/ai/providers/types.js";
import { answerFromKnowledge } from "../src/lib/geoAgent/answer.js";
import type { AgentOptions, AgentPage } from "../src/lib/geoAgent/agent/context.js";
import { agentTools } from "../src/lib/geoAgent/agent/tools.js";
import { geoAgentConfig } from "../src/lib/geoAgent/config.js";
import type { InterfaceElement } from "../src/lib/interfaceKnowledge/contracts.js";
import { buildNavigationGraph } from "../src/lib/interfaceKnowledge/navigation.js";
import { fact, interactive, geoTool, geoTranscript, geoTurn, limitation } from "./fixtures/geo-model.js";

const scope = { siteId: "site", orgId: "org" };
const control = (label: string, changes: Partial<InterfaceElement> = {}): InterfaceElement => ({
  id: randomUUID(), label, role: "button", category: "Controls", description: "Opens the invoicing form.", readable: true,
  selectors: ['[data-testid="invoice"]'], ...changes,
});
const page = (name: string, route: string, ...elements: InterfaceElement[]): AgentPage => ({
  id: randomUUID(), name, route, revision: randomUUID(),
  definition: { schemaVersion: 1, mode: "live", audience: "all", liveEnabled: true, description: "",
    staleDays: 30, skillIds: [], elements },
});
const invoice = control("New invoice");
const billing = page("Billing", "/billing", invoice);
const settings = page("Settings", "/settings", control("Billing", { role: "link", category: "Navigation", destination: "/billing" }));
const home = page("Home", "/", control("Settings", { role: "link", category: "Navigation", destination: "/settings" }));
const config = geoAgentConfig.parse({ schemaVersion: 1, appearance: {} });
const setup = (question: string, agentTurn: NonNullable<AiProvider["agentTurn"]>, extras: Partial<AgentOptions> = {}) => {
  const calls = vi.fn(agentTurn);
  const options: AgentOptions = { db: {} as Db, scope, config, question, history: [], signal: new AbortController().signal,
    onDelta: vi.fn(), embedder: null, access: { permitted: true, canStart: true }, ...extras,
    provider: { name: "mock", model: "geo-fixture", generate: vi.fn(), agentTurn: calls } };
  return { options, calls, answer: () => answerFromKnowledge(options) };
};

describe("LLM-first conversational entry", () => {
  it.each(["Hello", "What does this platform do?", "Wheres the invoce thing?", "I need to charge one of my customers",
    "How do I get back to the main screen?", "What's this button supposed to do?", "Can you show me?", "No, the other one",
    "Where does this link go?", "Help me finish this", "Don't highlight anything", "I changed my mind",
    "Take me through the whole setup", "Tell me how this feature works", "Does this have a teleporter?", "¿Dónde están mis facturas?",
    "මගේ ඉන්වොයිසි කොහෙද?"])("sends %s even with empty initial evidence", async question => {
    const fixture = setup(question, async input => {
      expect(geoTranscript(input).question).toBe(question);
      expect(input.messages).toHaveLength(1);
      return geoTurn([{ kind: "clarification", text: "What would you like help with?" }]);
    });
    expect((await fixture.answer()).message).toBe("What would you like help with?");
    expect(fixture.calls).toHaveBeenCalledTimes(1);
  });

  it("finishes a multilingual greeting in one model invocation without retrieval", async () => {
    const nav = vi.fn();
    const fixture = setup("Hola", async () => geoTurn([{ kind: "greeting", text: "¡Hola! ¿En qué te ayudo?" }]),
      { navigation: nav, page: home });
    const result = await fixture.answer();
    expect(result).toMatchObject({ message: "¡Hola! ¿En qué te ayudo?", reasoning: { providerCalls: 1, toolCalls: 0 } });
    expect(nav).not.toHaveBeenCalled();
  });

  it("reformulates a failed search, finds an explicit destination and prepares a cross-page task", async () => {
    const graph = vi.fn(async () => buildNavigationGraph([home, settings, billing]));
    const fixture = setup("I need to charge someone from here", async input => {
      const { get } = geoTranscript(input);
      const found = get("search_interface");
      const planned = get("plan_navigation");
      if (!found) return geoTurn([], [geoTool("search_interface", { query: "charges", kind: "page" }),
        geoTool("search_interface", { query: "Billing", kind: "page" })]);
      if (!planned) return geoTurn([], [geoTool("plan_navigation", { destination: found.items![0].page!.ref })]);
      return geoTurn([fact("Open Settings from Home, then select Billing from Settings.", planned.evidence!)], [],
        interactive("start_task", planned.verifiedPlan!));
    }, { page: home, navigation: graph });
    const result = await fixture.answer();
    expect(result.taskPlan).toMatchObject({ kind: "route", destination: billing.id, steps: [{ page: home.id }, { page: settings.id }] });
    expect(result.reasoning).toMatchObject({ providerCalls: 3, toolCalls: 3, inputTokens: 180, outputTokens: 60, totalTokens: 240 });
    expect(graph).toHaveBeenCalledTimes(1);
    expect(result.message).toContain("select Billing");
  });

  it("keeps the requested off-page control as the last step of a verified navigation task", async () => {
    const fixture = setup("Guide me to New invoice", async input => {
      const { get } = geoTranscript(input);
      const found = get("search_interface");
      const planned = get("plan_navigation");
      if (!found) return geoTurn([], [geoTool("search_interface", { query: "New invoice", kind: "element" })]);
      if (!planned) return geoTurn([], [geoTool("plan_navigation", { element: found.items![0].ref })]);
      return geoTurn([{ kind: "transition", text: "I can guide you there." }], [],
        interactive("start_task", planned.verifiedPlan!));
    }, { page: home, navigation: async () => buildNavigationGraph([home, settings, billing]),
      screen: { available: true, consent: false, current: async () => false } });
    const result = await fixture.answer();
    expect(result.taskPlan).toMatchObject({ kind: "workflow", steps: [
      { page: home.id, completion: { type: "route", destination: settings.id } },
      { page: settings.id, completion: { type: "route", destination: billing.id } },
      { page: billing.id, control: invoice.id, completion: { type: "manual" } },
    ] });
    expect(result.reasoning.providerCalls).toBe(3);
  });

  it("deduplicates repeated tool calls and reserves a bounded final turn", async () => {
    const fixture = setup("Keep looking", async input => {
      return input.finalOnly ? geoTurn([limitation("I couldn’t verify a matching control.")]) :
        geoTurn([], Array.from({ length: 12 }, () => geoTool("search_interface", { query: "unknown" })));
    }, { page: home, navigation: async () => buildNavigationGraph([home]) });
    const result = await fixture.answer();
    expect(result.reasoning).toMatchObject({ toolCalls: 8, providerCalls: 2, flags: ["budget_exhausted"] });
    expect(result.reasoning.tools.filter(tool => !tool.cached)).toHaveLength(1);
    expect(result.message).toContain("couldn’t verify");
  });

  it("propagates cancellation even if a provider ignores the abort signal", async () => {
    const controller = new AbortController();
    const fixture = setup("Help", () => new Promise(() => {}), { signal: controller.signal });
    const pending = fixture.answer();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fixture.options.onDelta).not.toHaveBeenCalled();
  });
});

describe("scoped Geo tools and evidence", () => {
  it("returns typo-tolerant bounded candidates, approved page content and verified links without selector or internal id exposure", async () => {
    const heading = control("Invoice settings", { role: "heading", category: "Content", description: "Configure payment terms." });
    const unknown = control("Other dashboard", { role: "link", destination: "/restricted" });
    const current = { ...billing, definition: { ...billing.definition, elements: [invoice, heading, unknown] } };
    const fixture = setup("Question", async () => geoTurn(), { page: current,
      navigation: async () => buildNavigationGraph([home, settings, current]) });
    const tools = agentTools(fixture.options, fixture.options.signal);
    const search = (await tools.execute(geoTool("search_interface", { query: "invoce", role: "button" }))).items;
    const content = await tools.execute(geoTool("get_page_content"));
    const links = await tools.execute(geoTool("get_navigation_links"));
    expect(search).toEqual([expect.objectContaining({ label: "New invoice", role: "button" })]);
    expect(content).toMatchObject({ items: [{ label: "Invoice settings", description: "Configure payment terms." }] });
    expect(links).toMatchObject({ items: [{ label: "Other dashboard", destination: { verified: false } }] });
    expect(JSON.stringify([search, content, links])).not.toMatch(/data-testid|\/restricted/);
    expect(JSON.stringify(search)).not.toContain(invoice.id);
  });

  it("does not use raw selectors or off-scope, stale, disabled or fabricated references for a highlight", async () => {
    const current = vi.fn(async () => true);
    const fixture = setup("Help", async () => geoTurn(), { page: billing,
      screen: { available: true, consent: true, current, observedAt: Date.now(),
        observation: { elements: [{ id: invoice.id, enabled: false }] } } });
    const tools = agentTools(fixture.options, fixture.options.signal);
    const reply = await tools.execute(geoTool("list_highlightable_elements"));
    const item = (reply.items as { ref: string }[])[0];
    expect(reply.items).toEqual([expect.objectContaining({ highlightable: false })]);
    expect(await tools.execute(geoTool("highlight_element", { element: item.ref }))).toEqual({ error: "highlight_unavailable" });
    expect(await tools.execute(geoTool("highlight_element", { element: item.ref, selector: "[data-testid=unknown]" }))).toEqual({ error: "invalid_arguments" });
    const other = agentTools({ ...fixture.options, scope: { orgId: "other", siteId: "other" } }, fixture.options.signal);
    expect(await other.execute(geoTool("inspect_element", { element: item.ref }))).toEqual({ error: "invalid_reference" });
    expect(await other.execute(geoTool("highlight_element", { element: "f".repeat(32) }))).toEqual({ error: "highlight_unavailable" });
  });

  it("discards revoked live evidence and refuses a fabricated claim despite a valid approved reference", async () => {
    let consent = true;
    const fixture = setup("Is the invoice button visible?", async input => {
      const seen = geoTranscript(input).get("get_screen_context");
      if (!seen) return geoTurn([], [geoTool("get_screen_context")]);
      consent = false;
      const item = seen.controls![0];
      return geoTurn([fact("New invoice is visible on the current screen.", item.live!.evidence, "live"),
        fact("New invoice automatically charges customers.", item.evidence),
        fact("New invoice is visible on the current screen.", item.evidence, "live"),
        fact("New invoice opens the invoicing form.", item.evidence),
        fact("The website is shutting down.", "a".repeat(32))]);
    }, { page: billing, screen: { available: true, consent: true, observedAt: Date.now(),
      observation: { elements: [{ id: invoice.id, enabled: true }] }, async current() { return consent; } } });
    expect((await fixture.answer()).message).toBe("New invoice opens the invoicing form.");
  });

  it.each([true, false])("offers a current-page highlight in one call with consent %s", async consent => {
    const graph = vi.fn();
    const read = vi.fn(async () => consent);
    const fixture = setup("I need to invioce a customer", async input => {
      const transcript = geoTranscript(input);
      const [target] = transcript.currentPage!.controls;
      expect(target).toMatchObject({ label: invoice.label, highlightable: true });
      expect(JSON.stringify(transcript.currentPage)).not.toContain(invoice.id);
      expect(JSON.stringify(transcript.currentPage)).not.toContain("data-testid");
      return geoTurn([fact("New invoice opens the invoicing form.", target.evidence)], [], interactive("highlight_element", target.ref));
    }, { page: billing, navigation: graph, screen: { available: true, consent, current: read } });
    const result = await fixture.answer();
    expect(result).toMatchObject({ highlight: invoice.id,
      actionDecision: { intent: "locate_element", outcome: "interactive" },
      reasoning: { providerCalls: 1, toolCalls: 0, firstActionMs: expect.any(Number) } });
    expect(graph).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["locate_element", "guide_workflow"] as const)("normalizes direct %s into a single adaptive task in one call", async intent => {
    const fixture = setup("New invoice", async input => {
      const [target] = geoTranscript(input).currentPage!.controls;
      return geoTurn([{ kind: "transition", text: "I can guide you." }], [],
        { kind: "interactive", intent, action: { type: "start_task", target: target.ref } });
    }, { page: billing, screen: { available: true, consent: false, current: async () => false } });
    const result = await fixture.answer();
    expect(result.reasoning).toMatchObject({ providerCalls: 1, toolCalls: 0 });
    expect(result.taskPlan).toMatchObject({ kind: "workflow", ...(intent === "locate_element" ? { location: true } : { partial: true }),
      steps: [{ control: invoice.id }] });
  });

  it("offers a verified single opening action without a planning round", async () => {
    const fixture = setup("Open New invoice", async input => {
      const [target] = geoTranscript(input).currentPage!.controls;
      return geoTurn([{ kind: "transition", text: "I can guide you." }], [],
        { kind: "interactive", intent: "guide_workflow", action: { type: "start_task", target: target.ref, completion: "expanded" } });
    }, { page: billing, screen: { available: true, consent: false, current: async () => false } });
    const result = await fixture.answer();
    expect(result.reasoning).toMatchObject({ providerCalls: 1, toolCalls: 0 });
    expect(result.taskPlan).toMatchObject({ kind: "workflow", steps: [{ control: invoice.id, completion: { type: "expanded" } }] });
    expect(result.taskPlan).not.toHaveProperty("partial");
  });

  it("offers a verified destination directly without a planning round", async () => {
    const fixture = setup("Go to Settings", async input => {
      const target = geoTranscript(input).currentPage!.controls[0];
      return geoTurn([{ kind: "transition", text: "I can guide you." }], [],
        { kind: "interactive", intent: "guide_workflow", action: { type: "start_task", target: target.ref, completion: "destination" } });
    }, { page: home, navigation: async () => buildNavigationGraph([home, settings, billing]),
      screen: { available: true, consent: false, current: async () => false } });
    const result = await fixture.answer();
    expect(result.reasoning).toMatchObject({ providerCalls: 1, toolCalls: 0 });
    expect(result.taskPlan).toMatchObject({ kind: "workflow", steps: [{ control: home.definition.elements[0].id, completion: { type: "route", destination: settings.id } }] });
    expect(result.taskPlan).not.toHaveProperty("partial");
  });

  it("keeps initial control context bounded and lets the model honor text-only preferences", async () => {
    const other = Array.from({ length: 24 }, (_, index) => control("Workspace " + index,
      { description: "Workspace settings. ".repeat(26), selectors: [] }));
    const current = { ...billing, definition: { ...billing.definition, elements: [...other, invoice] } };
    const fixture = setup("Just explain what New invoice does", async input => {
      const { currentPage } = geoTranscript(input);
      expect(currentPage!.controls.length).toBeLessThanOrEqual(8);
      expect(Buffer.byteLength(JSON.stringify(currentPage!.controls))).toBeLessThanOrEqual(2800);
      const target = currentPage!.controls[0];
      expect(target.label).toBe(invoice.label);
      return geoTurn([fact("New invoice opens the invoicing form.", target.evidence)], [],
        { kind: "text_only", reason: "visitor_requested" });
    }, { page: current, screen: { available: true, consent: false, async current() { return false; } } });
    const result = await fixture.answer();
    expect(result.highlight).toBeUndefined();
    expect(result.actionDecision.outcome).toBe("text_only");
    expect(fixture.calls).toHaveBeenCalledTimes(1);
  });

  it("corrects a reply that cites an available control but claims guidance is unavailable", async () => {
    const fixture = setup("I want to invoice my colleague", async input => {
      const [target] = geoTranscript(input).currentPage!.controls;
      const line = fact("New invoice opens the invoicing form.", target.evidence);
      return input.finalOnly ? geoTurn([line], [], interactive("highlight_element", target.ref)) :
        geoTurn([line, limitation("I can’t offer guidance.")], [],
          { kind: "guidance_unavailable", intent: "locate_element", reason: "no_verified_match" });
    }, { page: billing, screen: { available: true, consent: false, async current() { return false; } } });
    const result = await fixture.answer();
    expect(result.highlight).toBe(invoice.id);
    expect(result.reasoning).toMatchObject({ providerCalls: 2, flags: ["guidance_decision_mismatch", "corrected_decision"] });
  });

  it("accepts a grounded location answer when only a documentation workflow can be offered", async () => {
    const chunk = { chunkId: "chunk", documentId: "doc", sourceId: "source", title: "Invoice setup",
      content: "1. Open Billing.\n2. Click New invoice." };
    const rows = { from: () => rows, innerJoin: () => rows, where: () => rows, orderBy: () => rows,
      limit: async () => [chunk] };
    const fixture = setup("Where do I create a new invoice?", async input => {
      const { get } = geoTranscript(input);
      const search = get("search_knowledge");
      if (!search) return geoTurn([], [geoTool("search_knowledge", { query: "create a new invoice" })]);
      if (!get("create_guidance_plan")) {
        return geoTurn([], [geoTool("create_guidance_plan", { kind: "document", document: search.items![0].ref })]);
      }
      return geoTurn([fact("Open Billing and click New invoice.", search.items![0].evidence),
        limitation("I can’t highlight that control on this page.")], [],
      { kind: "guidance_unavailable", intent: "locate_element", reason: "no_verified_match" });
    }, { db: { select: () => rows } as unknown as Db, page: page("Home", "/"),
      config: { ...config, sourceIds: ["source"] }, screen: { available: true, consent: true, current: async () => true } });
    const result = await fixture.answer();
    expect(result.message).toContain("Open Billing and click New invoice.");
    expect(result.actionDecision).toMatchObject({ intent: "locate_element", outcome: "guidance_unavailable" });
    expect(result.taskPlan).toBeUndefined();
    expect(fixture.calls).toHaveBeenCalledTimes(3);
  });

  it("bounds correction and drops fabricated references and unsupported completion claims", async () => {
    const fixture = setup("Help me with a missing destination", async () =>
      geoTurn([{ kind: "transition", text: "I completed the task for you." }], [],
        interactive("highlight_element", "f".repeat(32))));
    const result = await fixture.answer();
    expect(result.highlight).toBeUndefined();
    expect(result.message).toContain("couldn’t verify a reliable response");
    expect(result.reasoning).toMatchObject({ providerCalls: 2, firstActionMs: null,
      flags: expect.arrayContaining(["unsupported_claim", "invalid_action_proposal"]) });
  });

  it("repairs a malformed clarification once using the original evidence and no tools", async () => {
    const question = "Create an order for protective packaging from Atlas Packaging with the quantity 1000.";
    const chunk = { chunkId: "product-chunk", documentId: "product-doc", sourceId: "source", title: "Product options",
      content: "Available inventory products include packaging boxes, shipping labels, protective wrapping and storage containers." };
    const rows = { from: () => rows, innerJoin: () => rows, where: () => rows, orderBy: () => rows, limit: async () => [chunk] };
    const fixture = setup(question, async input => {
      const context = JSON.parse(input.messages[0].text!);
      expect(context.question).toBe(question);
      const evidence = context.relevantKnowledge[0].evidence;
      const turn = geoTurn([]);
      if (!input.finalOnly) return { ...turn, text: JSON.stringify({ decision: { kind: "clarification" }, lines: [fact("Protective wrapping is available.", evidence)] }) };
      expect(input.tools).toHaveLength(0);
      expect(input.system).toContain("Include a short clarification question");
      return { ...turn, text: JSON.stringify({ kind: "clarify", question: "Do you mean Protective wrapping?", candidate: { label: "Protective wrapping", evidence } }) };
    }, { db: { select: () => rows } as unknown as Db, config: { ...config, sourceIds: ["source"] } });
    const result = await fixture.answer();
    expect(result.message).toBe("Do you mean Protective wrapping?");
    expect(result.actionDecision.outcome).toBe("clarification");
    expect(result.reasoning.providerCalls).toBe(2);
    expect(result.reasoning.toolCalls).toBe(0);
    expect(result.taskPlan).toBeUndefined();
  });

  it("distinguishes response failure from missing knowledge after a bounded correction", async () => {
    const chunk = { chunkId: "chunk", documentId: "doc", sourceId: "source", title: "Invoice setup", content: "Open Billing to create an invoice." };
    const rows = { from: () => rows, innerJoin: () => rows, where: () => rows, orderBy: () => rows, limit: async () => [chunk] };
    const fixture = setup("Where do I create an invoice?", async () => ({ ...geoTurn([]), text: "invalid" }),
      { db: { select: () => rows } as unknown as Db, config: { ...config, sourceIds: ["source"] } });
    const result = await fixture.answer();
    expect(result.retrievedCount).toBe(1);
    expect(result.message).toContain("found related help content");
    expect(result.reasoning.providerCalls).toBe(2);
    expect(result.reasoning.fallbackReason).toBe("invalid_guidance_decision");
    expect(result.taskPlan).toBeUndefined();
  });

  it("rejects an Execute decision that references a visitor-controlled plan", async () => {
    const fixture = setup("Open the invoice for me", async input => {
      const target = geoTranscript(input).currentPage!.controls[0];
      const turn = geoTurn([]);
      if (input.finalOnly) return { ...turn, text: JSON.stringify({ kind: "guide", intent: "locate_element", objective: "Find the invoice control", action: { type: "start_task", target: target.ref }, offer: "I can show you the control.", executionUnavailable: true }) };
      return { ...turn, text: JSON.stringify({ kind: "execute", objective: "Open the invoice", action: { type: "start_task", target: target.ref }, offer: "I can help." }) };
    }, { page: billing, screen: { available: true, consent: true, current: async () => true } });
    const result = await fixture.answer();
    expect(result.message).toContain("Automatic execution is unavailable");
    expect(result.taskPlan).toMatchObject({ kind: "workflow", location: true });
    expect(result.taskPlan).not.toHaveProperty("execution");
    expect(result.reasoning.providerCalls).toBe(2);
  });

  it("uses ranked headings, verified destination and active progress in one initial call", async () => {
    const current = { ...home, definition: { ...home.definition, description: "Workspace overview.",
      elements: [...home.definition.elements, control("Workspace navigation", { role: "heading", category: "Content" })] } };
    const fixture = setup("Continue to Settings", async input => {
      const context = JSON.parse(input.messages[0].text!);
      expect(context.currentPage).toMatchObject({ description: "Workspace overview.", headings: ["Workspace navigation"],
        controls: [expect.objectContaining({ destination: expect.objectContaining({ verified: true, name: "Settings" }) })] });
      expect(input.tools.map(tool => tool.name)).not.toContain("highlight_element");
      return geoTurn([fact(context.progress.instruction, context.progress.evidence, "live")], [], { kind: "continuation" });
    }, { page: current, navigation: async () => buildNavigationGraph([current, settings, billing]),
      access: { permitted: true, canStart: false, hasActiveGuidance: true },
      task: async () => ({ status: "guiding", step: 1, total: 2, instruction: "Open Workspace settings." }) });
    expect((await fixture.answer()).reasoning).toMatchObject({ providerCalls: 1, toolCalls: 0, inputTokens: 60, outputTokens: 20 });
  });

  it("allows a verified partial workflow and rejects an unsupported reveal", async () => {
    const unrelated = control("Export account", { selectors: ['[data-testid="export-account"]'] });
    const current = { ...billing, definition: { ...billing.definition, elements: [invoice, unrelated] } };
    const fixture = setup("Guide me to New invoice", async () => geoTurn(), { page: current, screen: {
      available: true, consent: false, current: async () => false,
    } });
    const tools = agentTools(fixture.options, fixture.options.signal);
    const initial = await tools.initialPage();
    const controls = initial!.controls;
    const first = controls.find(item => item.label === invoice.label)!;
    const second = controls.find(item => item.label === unrelated.label)!;
    const rejected = await tools.execute(geoTool("plan_workflow", { steps: [{ element: first.ref, reveal: second.ref }, { element: second.ref }] }));
    expect(rejected).toEqual({ error: "unverified_transition" });
    const planned = await tools.execute(geoTool("plan_workflow", { steps: [{ element: first.ref }], partial: true }));
    expect(planned).toHaveProperty("verifiedPlan");
    const proposal = await tools.resolveAction({ type: "start_task", target: (planned as { verifiedPlan: string }).verifiedPlan }, fixture.options.signal);
    expect(proposal).toMatchObject({ plan: { task: { kind: "workflow", partial: true, steps: [{ control: invoice.id, completion: { type: "observe" } }] } } });
  });

  it("infers an approved adjacent reveal without an explicit model reveal argument", async () => {
    const filter = control("Data sources", { description: "Opens Connect source." });
    const option = control("Connect source", { selectors: ['[data-testid="connect-source"]'] });
    const current = { ...billing, definition: { ...billing.definition, elements: [filter, option] } };
    const fixture = setup("Connect a data source", async () => geoTurn(), { page: current, screen: {
      available: true, consent: false, current: async () => false,
    } });
    const tools = agentTools(fixture.options, fixture.options.signal);
    const { controls } = (await tools.initialPage())!;
    const first = controls.find(item => item.label === filter.label)!;
    const second = controls.find(item => item.label === option.label)!;
    const planned = await tools.execute(geoTool("plan_workflow", { steps: [{ element: first.ref }, { element: second.ref }] }));
    const proposal = await tools.resolveAction({ type: "start_task", target: (planned as { verifiedPlan: string }).verifiedPlan }, fixture.options.signal);
    expect(proposal).toMatchObject({ plan: { task: { kind: "workflow", steps: [{ completion: { type: "visible", target: option.id } }, { completion: { type: "manual" } }] } } });
  });

  it("continues the verified active task without creating or advancing an action", async () => {
    const fixture = setup("Can we keep going?", async input => {
      const progress = geoTranscript(input).get("get_task_progress");
      return progress ? geoTurn([fact(progress.instruction!, progress.evidence!, "live")], [], { kind: "continuation" })
        : geoTurn([], [geoTool("get_task_progress")]);
    }, { page: home, access: { permitted: true, canStart: false, hasActiveGuidance: true },
      task: async () => ({ status: "guiding", step: 1, total: 2, instruction: "Open Workspace settings." }) });
    const result = await fixture.answer();
    expect(result).toMatchObject({ message: "Open Workspace settings.", actionDecision: { outcome: "continuation" } });
    expect(result.taskPlan).toBeUndefined();
    expect(result.highlight).toBeUndefined();
  });
});
