import { expect, it, vi } from "vitest";
import { resolveGeoTurn, type GeoConversationContext, type GeoHistoryTurn } from "../src/lib/geoAgent/conversation.js";
import { clipEvidence, plainEvidence, supportsClaim, type GeoEvidence } from "../src/lib/geoAgent/evidence.js";
import { requestEmbeddings } from "../src/lib/geoAgent/queryEmbeddings.js";
import { rankSkills, type RankedSkill } from "../src/lib/skills/ranking.js";

const domains = [
  { id: "reconcile", name: "Reconcile bank statement", summary: "Compare the bank statement to posted transactions.", examples: ["Match a bank statement against the bank ledger"], questions: [
    "Reconcile this bank statement", "Can I reconcile my bank statement?", "Please reconcile the statement", "Reoncile a bank statement", "Match my bank statement against the bank ledger",
  ] },
  { id: "reverse", name: "Reverse journal entry", summary: "Post a reversing journal entry in the original ledger.", examples: ["Undo a posted journal entry"], questions: [
    "How can I reverse a journal entry?", "Reverse my journal entry", "Revrse a journal entry", "Can I undo a posted journal entry?", "Please reverse this journal entry",
  ] },
  { id: "escalate", name: "Escalate support ticket", summary: "Escalate a ticket to the priority support queue.", examples: ["Promote a support ticket to the priority queue"], questions: [
    "Can you escalate a support ticket?", "Escalate my support ticket please", "Esclate a support ticket", "Where can I escalate a support ticket?", "Promote the support ticket to the priority queue",
  ] },
  { id: "assign", name: "Assign warehouse bin", summary: "Assign a warehouse bin to an item in inventory.", examples: ["Allocate a warehouse bin"], questions: [
    "Assign the warehouse bin", "How can I assign a bin?", "Assgin my warehouse bin", "Allocate a warehouse bin please", "I need to assign a warehouse bin",
  ] },
  { id: "requisition", name: "Generate purchase requisition", summary: "Create a purchase requisition for internal approval.", examples: ["Raise a purchase requisition"], questions: [
    "Generate a purchase requisition", "Can I create a purchase requisition?", "How do I make a purchase requistion?", "Raise a purchase requisition please", "Where can I generate my purchase requisition?",
  ] },
  { id: "rebalance", name: "Rebalance production schedule", summary: "Rebalance a production schedule across the available shifts.", examples: ["Redistribute the production schedule"], questions: [
    "Rebalance my production schedule", "Please rebalance the production schedule", "How can I rebalnce a production schedule?", "I want to rebalance the production schedule", "Redistribute a production schedule",
  ] },
  { id: "reassign", name: "Reassign sales territory", summary: "Reassign a sales territory to a sales representative.", examples: ["Transfer a sales territory"], questions: [
    "Reassign a sales territory", "Reasign my sales territory", "Can I transfer a sales territory?", "Please reassign the territory", "Where can I reassign a sales territory?",
  ] },
  { id: "webhook", name: "Configure webhook", summary: "Enter the endpoint for a webhook.", examples: ["Set up a webhook"], questions: [
    "How do I configure a webhook?", "Configure the webhook please", "Set up my webhook", "Configure a webhok", "Can I configure the webhook?",
  ] },
  { id: "duplicate", name: "Duplicate invoice", summary: "Copy editable invoice fields to a new draft.", examples: ["Clone an invoice"], questions: [
    "I want to duplicate an invoice", "Clone an invoice please", "Duplicate the invoice", "Duplciate an invoice", "Where can I duplicate an invoice?",
  ] },
  { id: "approve", name: "Approve invoice", summary: "Approve the invoice for posting to accounts payable.", examples: ["Authorize the invoice for posting"], questions: [
    "Can I approve this invoice?", "Approve the invoice", "How do I apporve an invoice?", "Authorize an invoice for posting", "Please approve this invoice",
  ] },
  { id: "create", name: "Create invoice", summary: "Start a new draft invoice for a customer.", examples: ["Draft a new invoice"], questions: [
    "How do I create an invoice?", "Make an invoice please", "Draft a new invoice", "Create a new invioce", "Create the invoice instead of deleting it",
  ] },
  { id: "edit", name: "Edit invoice", summary: "Modify fields on an existing invoice draft.", examples: ["Revise invoice details"], questions: [
    "Edit my invoice", "How can I update an invoice?", "Revise the invoice details", "Can I modify an invioce?", "Please edit this invoice",
  ] },
  { id: "download", name: "Download invoice", summary: "Save a PDF of your invoice.", examples: ["Export an invoice PDF"], questions: [
    "I don't want to delete the invoice; I want to download it", "Export the invoice PDF", "Please download my invoice", "Downlaod a copy of my invoice", "I need to download the invoice, rather than void it",
  ] },
  { id: "void", name: "Void invoice", summary: "Void a single issued invoice.", examples: ["Cancel an issued invoice"], questions: [
    "I want to void this invoice", "Cancel an invoice", "Void an invioce", "Can I void the issued invoice?", "Please void the invoice",
  ] },
  { id: "delete", name: "Delete invoice", summary: "Delete the draft invoice.", examples: ["Remove a draft invoice"], questions: [
    "Delete my draft invoice", "How can I remove an invoice?", "Delete an invioce", "Can I delete this invoice?", "Remove the draft invoice",
  ] },
  { id: "timeoff", name: "Submit leave request", summary: "Submit a leave request for supervisor review.", examples: ["File a leave request"], questions: [
    "How do I submit a leave request?", "File my leave request", "Submit a levae request", "Where can I submit a leave request?", "Please submit my leave request",
  ] },
  { id: "referral", name: "Route patient referral", summary: "Route a patient referral to the intake team.", examples: ["Forward a patient referral"], questions: [
    "Route the patient referral", "Forward the patient referral", "I want to route a patinet referral", "Can I route a referral?", "Please route a patient referral",
  ] },
];

const skills: RankedSkill[] = domains.map(({ id, name, summary, examples }) => ({
  id, versionId: id + "-approved", name, similarity: null,
  metadata: { name, description: summary, intentExamples: examples, keywords: [], preconditions: [] },
}));
const abstentions = [
  "Do not delete my invoice", "I don't want to undo a posted journal entry", "Don't escalate this support ticket",
  "What is a bank statement?", "How much does an escalation cost?", "Where is the warehouse?", "Define purchase requisition",
  "Audit a supplier contract", "Merge financial accounts", "Launch a new satellite", "Reverse a purchase requisition",
  "Bulk delete my invoices", "Cancel all issued invoices", "Reassign every invoice", "Create a recurring invoice",
  "Diagnose liver disease", "Route a warehouse bin", "Set a webhook on the moon", "Reconcile a sales territory",
  "Export my tax paperwork", "Duplicate an asset record", "Configure my sales budget", "Revoke recruiter credentials",
  "I need help", "Can you show me?", "Show order shipment", "The ticket footer has unreadable marks",
];
const ambiguous = ["Help with invoices", "Create or download invoice", "Approve then download invoice", "Edit or duplicate invoice"];

it("evaluates 116 labeled retrieval cases separately from response generation", () => {
  let top1 = 0;
  let top3 = 0;
  const misses = [];
  const scenarios = domains.flatMap(({ id, questions }) => questions.map(question => ({ id, question })));
  for (const { id, question } of scenarios) {
    const result = rankSkills(question, skills);
    if (result.decision.decision === "recommend_skill" && result.decision.skillId === id) top1++;
    else misses.push({ question, expected: id, actual: result.decision.decision === "recommend_skill" ? result.decision.skillId : result.decision.decision });
    if (result.ranked.slice(0, 3).some(skill => skill.id === id)) top3++;
  }
  const falseRecommendations = abstentions.filter(query => rankSkills(query, skills).decision.decision === "recommend_skill");
  const clarifyCount = ambiguous.filter(query => rankSkills(query, skills).decision.decision === "clarify").length;
  console.info("Geo foundation retrieval", { supported: scenarios.length, top1, top3,
    correctAbstentions: abstentions.length - falseRecommendations.length, abstentions: abstentions.length,
    clarifyCount, ambiguityScenarios: ambiguous.length, falseRecommendations, misses });
  expect(top1 / scenarios.length).toBeGreaterThanOrEqual(0.9);
  expect(top3 / scenarios.length).toBeGreaterThanOrEqual(0.9);
  expect(falseRecommendations).toEqual([]);
  expect(clarifyCount).toBe(ambiguous.length);
});

const T0 = 1_000_000;
const choices = ["approve", "create", "download"].map(id => {
  const skill = skills.find(skill => skill.id === id)!;
  return { id: skill.id, versionId: skill.versionId, name: skill.name };
});
const pending: GeoConversationContext = { schemaVersion: 1, response: "clarification", goal: "Help with invoices", pending: choices, pendingUntil: T0 + 30_000 };
const selected: GeoConversationContext = { schemaVersion: 1, response: "answer", goal: "Create invoice", selected: choices[1] };
const history = (context: GeoConversationContext | unknown): GeoHistoryTurn[] => [
  { question: "Help with invoices", message: "Which of these would you like help with? Approve invoice / Create invoice / Download invoice.", context, createdAt: new Date(T0) },
];
const selections = [
  ["The first one.", "approve"], ["1", "approve"], ["Approve invoice", "approve"], ["Approve", "approve"],
  ["The second one", "create"], ["2nd", "create"], ["I'll take option 2", "create"], ["Create", "create"],
  ["The third one please", "download"], ["Select number 3", "download"], ["Go with Download invoice", "download"],
  ["I need to download an invoice", "download"], ["Can you show me how to download the invoice?", "download"],
  ["Let's approve the invoice", "approve"], ["Please create an invoice", "create"],
] as const;
const contextual = [
  ["Can you show me?", "Create invoice", "create"], ["Walk me through that", "Create invoice", "create"],
  ["What’s next?", "Create invoice", "create"], ["How do I do it?", "Create invoice", "create"],
  ["Why is this not working?", "Why is this not working?\nCreate invoice", undefined],
  ["How much does it cost?", "How much does it cost?\nCreate invoice", undefined],
  ["What does that mean?", "What does that mean?\nCreate invoice", undefined],
  ["Actually, invite a teammate", "Actually, invite a teammate", undefined],
  ["How do I restart this service?", "How do I restart this service?", undefined],
  ["I need to rebalance a production schedule", "I need to rebalance a production schedule", undefined],
  ["What is a journal entry?", "What is a journal entry?", undefined],
  ["Can I edit an invoice instead?", "Can I edit an invoice instead?", undefined],
] as const;

it("evaluates 37 labeled multi-turn scenarios with versioned choices and bounded context", () => {
  const unresolved = selections.filter(([reply, id]) => resolveGeoTurn(reply, history(pending), T0 + 600).selected?.id !== id);
  const wrongContext = contextual.filter(([query, expected, id]) => {
    const result = resolveGeoTurn(query.replace("’", "'"), history(selected), T0 + 600);
    return result.query !== expected || result.selected?.id !== id;
  });
  const lifecycle = [
    ["Help with invoices", pending, T0 + 600, "clarify"],
    ["Yes", pending, T0 + 600, "clarify"],
    ["4", pending, T0 + 600, "clarify"],
    ["Yes", { ...pending, response: "redirect" }, T0 + 600, "unresolved"],
    ["Never mind", pending, T0 + 600, "cancel"],
    ["Cancel the walkthrough", selected, T0 + 600, "cancel"],
    ["None of these", pending, T0 + 600, "cancel"],
    ["The second one", pending, T0 + 40_000, "expired"],
    ["Download invoice", pending, T0 + 40_000, "expired"],
    ["The first one", { ...pending, response: "redirect" }, T0 + 60_000, "expired"],
  ] as const;
  for (const [query, context, now, expected] of lifecycle) expect(resolveGeoTurn(query, history(context), now).intervention).toBe(expected);
  expect(resolveGeoTurn("Create", history(undefined), T0 + 600).query).toBe("Create invoice");
  expect(resolveGeoTurn("Can you show me?", [], T0).missingContext).toBe(true);
  expect(resolveGeoTurn("Can you show me?", history({ schemaVersion: 1, response: "redirect" }), T0 + 600).selected).toBeUndefined();
  console.info("Geo foundation context", { resolved: selections.length - unresolved.length, selectionScenarios: selections.length,
    contextual: contextual.length - wrongContext.length, contextScenarios: contextual.length, lifecycleScenarios: lifecycle.length, unresolved, wrongContext });
  expect(unresolved).toEqual([]);
  expect(wrongContext).toEqual([]);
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
