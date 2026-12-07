import { describe, expect, it, vi } from "vitest";
import { answerFromKnowledge } from "../src/lib/geoAgent/answer.js";
import { geoAgentConfig } from "../src/lib/geoAgent/config.js";
import { resolveActionIntent } from "../src/lib/geoAgent/intent.js";
import { interfaceEvidence } from "../src/lib/interfaceKnowledge/reasoning.js";
import * as retrieval from "../src/lib/geoAgent/adaptiveRetrieval.js";
import type { Db } from "../src/db/client.js";
import type { AiProvider } from "../src/lib/ai/providers/types.js";

import { cases, fixture, products } from "./fixtures/geoActionEvaluation.js";

it.each(cases)("$slice $page · $question → $action", ({ question, approved, action }) => {
  expect(resolveActionIntent(question).intent).toBe("locate_element");
  expect(interfaceEvidence(approved, question).highlight).toBe(action);
});

const base = {
  db: {} as Db, scope: { orgId: "org", siteId: "site" },
  config: geoAgentConfig.parse({ schemaVersion: 1, appearance: {}, sourceIds: [] }),
  provider: null, publicOnly: true, embedder: null, history: [],
  signal: new AbortController().signal, onDelta() {}, interfaceRevision: "current",
};

it("offers guidance for an exact how-to target when the model returns only grounded text", async () => {
  const approved = fixture(["Dashboard", "Sync workspace", "Workspace actions", "Activity"]);
  const knowledge = vi.spyOn(retrieval, "retrieveGeoKnowledge").mockResolvedValueOnce({
    matches: [{ chunkId: "chunk", sourceId: "source", documentId: "doc", title: "Dashboard docs", heading: null,
      content: "Clicking Sync workspace starts a background job.", url: null, score: 1 }],
    rounds: 1, extraTimedOut: false,
  });
  const generate = vi.fn<AiProvider["generate"]>(async () => ({
    text: JSON.stringify({ lines: ["Clicking Sync workspace starts a background job. [[K1]]"] }), provider: "mock", model: "local",
    usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
  }));
  const result = await answerFromKnowledge({ ...base, interfaceContext: approved,
    question: "how to sync workspace", history: [{ question: "how to go to dashboard?", message: "I couldn’t find an answer." }],
    provider: { name: "mock", model: "local", generate } });
  knowledge.mockRestore();
  expect(generate).toHaveBeenCalledOnce();
  expect(result.message).toBe("Clicking Sync workspace starts a background job.");
  expect(result.highlight).toBe("child");
});

it("uses a readable Dashboard link for a navigation request before its destination is verified", async () => {
  const approved = fixture(["Home", "Dashboard", "Main navigation", "Activity"]);
  approved.definition.elements[2] = { ...approved.definition.elements[2], role: "link", category: "Navigation", description: "Link labeled Dashboard." };
  const result = await answerFromKnowledge({ ...base, interfaceContext: approved, question: "how to go to dashboard?" });
  expect(result.message).toContain("I couldn’t verify where it leads.");
  expect(result.highlight).toBe("child");
});

it("grounds the model in the verified destination and approved site content without exposing restricted links", async () => {
  const approved = fixture(["Home", "Workspace settings", "Main navigation", "Activity"]);
  const link = { ...approved.definition.elements[2], role: "link" as const, category: "Navigation" as const, description: "", destination: "/settings" };
  approved.definition.elements = [link, { ...link, id: "restricted", label: "Restricted settings", destination: "/restricted" }];
  const description = "Workspace settings lets you manage billing and integrations.";
  const settings = { name: "Settings", route: "/settings", definition: { ...approved.definition, elements: [], description } };
  approved.related = [settings];
  approved.destinations = new Map([[settings.route, settings]]);
  const generate = vi.fn<AiProvider["generate"]>(async () => ({
    text: JSON.stringify({ lines: [`${description} [[I2]]`] }), provider: "mock", model: "local",
    usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
  }));
  const result = await answerFromKnowledge({ ...base, interfaceContext: approved, question: "What are workspace settings for?",
    provider: { name: "mock", model: "local", generate } });
  const prompt = JSON.parse(generate.mock.calls[0][0].prompt);
  expect(prompt.excerpts).toEqual([
    expect.objectContaining({ id: "I1", role: "link", excerpt: expect.stringContaining("“Workspace settings” links to the Settings page.") }),
    expect.objectContaining({ id: "I2", role: "page", excerpt: description }),
  ]);
  expect(prompt).not.toHaveProperty("candidates");
  expect(result.message).toBe(description);
  expect(result.highlight).toBeUndefined();
  const linkAnswer = await answerFromKnowledge({ ...base, interfaceContext: approved, question: "Where does the Workspace settings link go?" });
  expect(linkAnswer.message).toContain("links to the Settings page.");
  expect(linkAnswer.highlight).toBeUndefined();
});
const followUps = products.flatMap(product => {
  const [, label, parent] = product;
  const question = `How do I ${label.toLowerCase()}?`;
  const current = [{ question, message: label }];
  const expired = [{ question, message: label, createdAt: new Date(0) }];
  return [
    { product, history: current, prompt: "Show me.", target: "child", revision: "current" },
    { product, history: current, prompt: "Point it out.", target: "child", revision: "current" },
    { product, history: expired, prompt: "Show me.", target: undefined, revision: "current" },
    { product, history: [...current, { question: "Never mind", message: "Okay" }], prompt: "Show me.", target: undefined, revision: "current" },
    { product, history: current, prompt: "Don't highlight it.", target: undefined, revision: "current" },
    { product, history: current, prompt: `Where is ${parent}?`, target: "parent", revision: "current" },
    { product, history: current, prompt: "What next?", target: undefined, revision: "current" },
    { product, history: current, prompt: `Click ${label} for me.`, target: undefined, revision: "current" },
  ];
});

it.each(followUps)("resolves $prompt against $product.0", async ({ product, history, prompt, target, revision }) => {
  const result = await answerFromKnowledge({ ...base, history, question: prompt, interfaceRevision: revision, interfaceContext: fixture(product) });
  expect(result.highlight).toBe(target);
  expect(result.reasoning.providerCalls).toBe(0);
});

describe("provider action contract", () => {
  const approved = fixture(products[3]);
  const question = "Can you point me to the variant assignment thing?";
  const action = { type: "highlight_element", candidateRef: "I1" };
  const decision = { schemaVersion: 1, intent: "locate_element", lines: [], proposal: action };
  const run = (payload: unknown, failure?: Error) => {
    const generate = vi.fn<AiProvider["generate"]>(async () => {
      if (failure) throw failure;
      return { text: typeof payload === "string" ? payload : JSON.stringify(payload), provider: "mock", model: "local",
        usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 } };
    });
    return { generate, result: answerFromKnowledge({ ...base, question, interfaceContext: approved,
      provider: { name: "mock", model: "local", generate } }) };
  };

  it("selects a request-local approved control in one call and renders grounded text", async () => {
    const { generate, result } = run(decision);
    const answer = await result;
    expect(answer.highlight).toBe("child");
    expect(answer.message).toContain("Assign variant");
    expect(answer.actionDecision).toMatchObject({ resolution: "model", capability: "highlight_element", candidate: "Assign variant" });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0].prompt).not.toContain('"id":"child"');
    expect(answer.tokens).toBe(35);
  });

  it.each([
    { ...action, candidateRef: "I99" },
    { ...action, candidateRef: "child" },
    { ...action, selector: "#secret" },
    { ...action, type: "click" },
  ])("discards an invalid action and retains independently grounded text $candidateRef", async proposal => {
    const { result } = run({ ...decision, proposal, lines: ["Button labeled Assign variant. [[I1]]"] });
    const answer = await result;
    expect(answer.highlight).toBeUndefined();
    expect(answer.message).toContain("Button labeled Assign variant.");
  });

  it.each([
    { ...decision, lines: ["Button labeled Assign variant. [[I99]]"] },
    { ...decision, lines: ["The operation succeeded. [[I1]]"] },
    { ...decision, intent: "explain" },
    "{",
  ])("fails closed on invalid, unsupported, or incomplete output", async payload => {
    const answer = await run(payload).result;
    expect(answer.highlight).toBeUndefined();
    expect(answer.message).not.toContain("The operation succeeded.");
  });

  it("returns a local limitation when the provider is unavailable", async () => {
    const answer = await run(decision, new Error("provider offline")).result;
    expect(answer.highlight).toBeUndefined();
    expect(answer.reasoning.flags).toContain("provider_failure");
  });

  it("uses an approved parent to resolve a clarification and discards stale choices", async () => {
    const interfaceContext = fixture(products[3], { duplicate: true });
    const question = "Where is Assign variant?";
    const first = await answerFromKnowledge({ ...base, interfaceContext, question });
    expect(first.highlight).toBeUndefined();
    expect(first.message).toContain("under Smart onboarding or Assign variant under Advanced onboarding");
    const history = [{ question, message: first.message, context: first.diagnostics.conversation }];
    const answer = (interfaceRevision: string) => answerFromKnowledge({ ...base, interfaceRevision, interfaceContext, history, question: "The first one" });
    expect((await answer("current")).highlight).toBe("child");
    expect((await answer("stale")).highlight).toBeUndefined();
  });
});
