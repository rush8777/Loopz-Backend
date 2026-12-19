import { expect, it, vi } from "vitest";
import { clipEvidence, plainEvidence, supportsClaim, type GeoEvidence } from "../src/lib/geoAgent/evidence.js";
import { requestEmbeddings } from "../src/lib/geoAgent/queryEmbeddings.js";
import { References, supported, validateResponse, type Evidence } from "../src/lib/geoAgent/agent/grounding.js";

it("renders only backend-verified capability statements and rejects stale facts", async () => {
  const evidence = new References<Evidence>();
  const text = "Approved preparation: select “Boxes” in “Product” and enter “200” in “Quantity”. Separate execution consent is required.";
  const current = evidence.add("capability", { text, renderedFact: text, current: async () => true });
  const stale = evidence.add("stale", { text, renderedFact: text, current: async () => false });
  const ordinary = evidence.add("ordinary", { text });
  const raw = JSON.stringify({ kind: "answer", reason: "explanation", lines: [
    { kind: "verified_fact", evidence: current }, { kind: "verified_fact", evidence: stale }, { kind: "verified_fact", evidence: ordinary },
  ] });
  expect(await validateResponse(raw, evidence, new AbortController().signal)).toMatchObject({ message: text, rejectedLines: 2 });
});

it("uses a complete cited status definition when unrelated limitations prevent verifying the paraphrase", async () => {
  const approved = "Approved indicates that a purchase order has been authorized.";
  const received = "Received indicates that the purchased goods have been received.";
  const limitation = "Creating a purchase order does not immediately increase available inventory.";
  const terms = { text: [approved, received, limitation].join("\n\n"), sourceParagraphs: [approved, received, limitation] };
  const docs = new References<Evidence>();
  const reference = docs.add("terms", terms);
  const decision = { kind: "text_only", reason: "explanation" };
  const lines = [
    { kind: "fact", text: "Approved means the purchase order was authorized.", sourceParagraph: 1, evidence: [reference] },
    { kind: "fact", text: "Received means the goods arrived.", sourceParagraph: 2, evidence: [reference] },
    { kind: "fact", text: "Received automatically wires the full amount.", sourceParagraph: 4, evidence: [reference] },
  ];
  expect(supported(lines[0].text, [terms])).toBe(false);
  const response = await validateResponse(JSON.stringify({ decision, lines }), docs, new AbortController().signal);
  expect(response).toMatchObject({ message: approved + "\n" + received, rejectedLines: 1 });
  const implicit = await validateResponse(JSON.stringify({ decision, lines: lines.slice(0, 2).map(({ sourceParagraph: _, ...line }) => line) }), docs, new AbortController().signal);
  expect(implicit).toMatchObject({ message: approved + "\n" + received, rejectedLines: 0 });
  const conditional = docs.add("conditional", { text: approved + " Confirm approval only if funds are available.",
    sourceParagraphs: [approved] });
  const constrained = await validateResponse(JSON.stringify({ decision,
    lines: [{ ...lines[0], evidence: [conditional] }] }), docs, new AbortController().signal);
  expect(constrained?.message).toBe("");
  const missingCondition = await validateResponse(JSON.stringify({ decision,
    lines: [{ kind: "fact", text: lines[0].text, evidence: [conditional] }] }), docs, new AbortController().signal);
  expect(missingCondition?.message).toBe("");
});


it("requires actual evidence support and keeps statements with their conditions", () => {
  const doc: GeoEvidence = { schemaVersion: 1, kind: "document", id: "K1", score: 1,
    citation: { title: "Voiding policy", documentId: "d", url: null }, section: null,
    excerpt: "Do not void the invoice if a payment has cleared. Retry after 1.25 hours." };
  const skill: GeoEvidence = { schemaVersion: 1, kind: "skill", id: "S1", eligible: true, name: "Void invoice", intentExamples: [],
    revision: "published", excerpt: "Void an issued invoice with manager approval." };
  const claims = [
    ["Do not void an invoice if a payment has cleared.", [doc], true],
    ["Void an invoice if a payment has cleared.", [doc], false],
    ["Do not void the invoice.", [doc], false],
    ["Retry after 125 hours.", [doc], false],
    ["Retry after 1.25 hours.", [doc], true],
    ["Void an issued invoice with manager approval.", [skill], true],
    ["Void an issued invoice without manager approval.", [skill], false],
    ["Void an issued invoice with manager approval.", [skill, doc], false],
    ["Delete the payment.", [doc, skill], false],
  ] as const;
  for (const [claim, evidence, expected] of claims) expect(supportsClaim(claim, [...evidence])).toBe(expected);
  expect(plainEvidence("See https://example.test/private [[S1]]")).toBe("See");
  expect(clipEvidence("Open a single record. Delete it only after approval.", 34)).toBe("Open a single record.");
  expect(clipEvidence("Delete records only after approval.", 17)).toBe("");
});

it("shares concurrent compatible vectors, accounts once and isolates aborts, inputs and turns", async () => {
  const upstream = vi.fn(async () => ({ vectors: [[1, 2]], tokens: 4 }));
  const embedder = { key: "test:2:v1", dimensions: 2, embed: upstream };
  const caller = new AbortController();
  const request = new AbortController();
  const shared = requestEmbeddings(embedder, request.signal);
  const first = shared.embedder!.embed(["Route a referral"], caller.signal);
  const second = shared.embedder!.embed(["Route a referral"], request.signal);
  caller.abort(new Error("Skill ranking timed out"));
  await expect(first).rejects.toThrow("timed out");
  expect(await second).toEqual({ vectors: [[1, 2]], tokens: 4 });
  const usage = { ...shared.usage };
  expect(usage).toEqual({ calls: 1, tokens: 4, failed: false });
  await shared.embedder!.embed(["Route it"], request.signal);
  await requestEmbeddings({ ...embedder, key: "test:2:v2" }, request.signal).embedder!.embed(["Route a referral"], request.signal);
  expect(upstream).toHaveBeenCalledTimes(3);
  const failed = requestEmbeddings({ ...embedder, embed: () => Promise.reject(new Error("unavailable")) }, request.signal);
  await expect(failed.embedder!.embed(["Route a referral"], request.signal)).rejects.toThrow("unavailable");
  await expect(failed.embedder!.embed(["Route a referral"], request.signal)).rejects.toThrow("unavailable");
  expect(failed.usage).toEqual({ calls: 1, tokens: 0, failed: true });
});
