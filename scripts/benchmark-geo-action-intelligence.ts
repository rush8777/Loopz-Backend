import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cases } from "../tests/fixtures/geoActionEvaluation.js";
import { interfaceEvidence } from "../src/lib/interfaceKnowledge/reasoning.js";
import { isLocationQuestion } from "../src/lib/geoAgent/highlight.js";
import { resolveActionIntent } from "../src/lib/geoAgent/intent.js";

const baseline = process.argv[2];
if (!baseline) throw new Error("Provide the verified baseline checkout path.");
const fromBaseline = (source: string) => import(pathToFileURL(resolve(baseline, "src/lib", source)).href);
const before = await fromBaseline("interfaceKnowledge/reasoning.ts") as { interfaceEvidence: typeof interfaceEvidence };
const beforeIntent = await fromBaseline("geoAgent/highlight.ts") as { isLocationQuestion: typeof isLocationQuestion };

for (const [revision, evidence, locates] of [
  ["baseline", before.interfaceEvidence, beforeIntent.isLocationQuestion],
  ["updated", interfaceEvidence, (question: string) => resolveActionIntent(question).intent === "locate_element"],
] as const) {
  const heldOut = cases.filter(item => item.slice === "held-out");
  const outcomes = heldOut.map(item => ({ ...item, located: locates(item.question),
    actionSent: evidence(item.approved, item.question).highlight }));
  const count = (condition: (item: typeof outcomes[number]) => boolean) => outcomes.filter(condition).length;
  const samples: number[] = [];
  for (let cycle = 0; cycle < 30; cycle++) {
    for (const { question, approved } of heldOut) {
      const started = performance.now();
      evidence(approved, question);
      samples.push(performance.now() - started);
    }
  }
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => +samples[Math.ceil(samples.length * p) - 1].toFixed(4);
  console.log(JSON.stringify({
    revision, cases: outcomes.length, located: count(item => item.located),
    supported: count(item => !!item.action), issued: count(item => !!item.actionSent),
    correct: count(item => item.actionSent === item.action),
    correctIssued: count(item => !!item.actionSent && item.actionSent === item.action),
    incorrectIssued: count(item => !!item.actionSent && item.actionSent !== item.action),
    parentSubstitution: count(item => !item.action && item.actionSent === "parent"),
    unauthorized: count(item => item.actionSent === "child" && !item.approved.definition.elements.some(element => element.id === "child" && element.readable)
      || item.actionSent === "child" && !!item.approved.observation?.some(observation => observation.id === "child" && observation.enabled === false)),
    processingMs: { p50: percentile(0.5), p95: percentile(0.95), samples: samples.length },
  }));
}
