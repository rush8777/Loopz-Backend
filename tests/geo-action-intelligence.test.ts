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
import { fact, geoTool, geoTranscript, geoTurn, limitation } from "./fixtures/geo-model.js";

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
      const action = get("start_task");
      if (!found) return geoTurn([], [geoTool("search_interface", { query: "charges", kind: "page" }),
        geoTool("search_interface", { query: "Billing", kind: "page" })]);
      if (!planned) return geoTurn([], [geoTool("plan_navigation", { destination: found.items![0].page!.ref })]);
      if (!action) return geoTurn([], [geoTool("start_task", { plan: planned.verifiedPlan })]);
      return geoTurn([fact("Open Settings from Home, then select Billing from Settings.", planned.evidence!)], [], action.proposal);
    }, { page: home, navigation: graph });
    const result = await fixture.answer();
    expect(result.taskPlan).toMatchObject({ kind: "route", destination: billing.id, steps: [{ page: home.id }, { page: settings.id }] });
    expect(result.reasoning).toMatchObject({ providerCalls: 4, toolCalls: 4, inputTokens: 240, outputTokens: 80, totalTokens: 320 });
    expect(graph).toHaveBeenCalledTimes(1);
    expect(result.message).toContain("select Billing");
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

  it("removes an offer if the model changes its decision or the visitor no longer consents", async () => {
    const run = (revoke: boolean) => {
      let consent = true;
      return setup("Show me the invoice form", async (input: AiAgentInput) => {
        const { get } = geoTranscript(input);
        const candidates = get("list_highlightable_elements");
        if (!candidates) return geoTurn([], [geoTool("list_highlightable_elements")]);
        const candidate = candidates.items![0];
        const prepared = get("highlight_element");
        if (!prepared) return geoTurn([], [geoTool("highlight_element", { element: candidate.ref })]);
        if (revoke) consent = false;
        return geoTurn([fact("New invoice opens the invoicing form.", candidate.evidence)], [], revoke ? prepared.proposal : undefined);
      }, { page: billing, screen: { available: true, consent: true, async current() { return consent; } } });
    };
    expect((await run(false).answer()).highlight).toBeUndefined();
    const revoked = await run(true).answer();
    expect(revoked.highlight).toBeUndefined();
    expect(revoked.reasoning.flags).toContain("invalid_action_proposal");
  });
});
