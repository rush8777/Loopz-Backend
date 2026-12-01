import type { GeoEvidence } from "../geoAgent/evidence.js";
import type { InterfaceDefinition, InterfaceObservation } from "./contracts.js";

export type ApprovedInterface = { name: string; definition: InterfaceDefinition; observation?: InterfaceObservation["elements"]; structure?: InterfaceObservation["structure"] };
const ignored = new Set("can i how do does where what is the a an my your please look find use need this that to in on from me for button screen page open now current here why".split(" "));
function words(text: string) {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length > 1 && !ignored.has(word)).map(word => word.length > 4 && !word.endsWith("ss") ? word.replace(/s$/, "") : word))];
}

export function interfaceEvidence(context: ApprovedInterface, question: string) {
  const terms = words(question);
  const observations = new Map(context.observation?.map(element => [element.id, element]));
  const ranked = context.definition.elements.filter(element => element.readable).map(element => {
    const label = words(element.label);
    const description = words(element.description);
    const score = terms.reduce((total, term) => total + (label.includes(term) ? 3 : description.includes(term) ? 1 : 0), 0);
    return { element, score, live: observations.get(element.id) };
  }).filter(match => match.score >= 3).sort((a, b) => b.score - a.score).slice(0, 4);
  const evidence: GeoEvidence[] = [];
  let direct: string | undefined;
  let fallback: string | undefined;
  const stateQuestion = /\b(open|closed|expanded|collapsed|disabled|enabled|required|available|visible|on my screen)\b/i.test(question)
    && /^(?:is|are|why|which|what)\b/i.test(question.trim());
  for (const [i, { element, live, score }] of ranked.entries()) {
    const label = element.label;
    const about = [`${context.name} has a control labeled “${label}”.`, element.description].filter(Boolean).join(" ");
    evidence.push({ schemaVersion: 1, kind: "interface", id: `I${i + 1}`, excerpt: about, label, role: element.role });
    const states = live ? [
      `“${label}” appears on the current screen.`,
      ...(live.expanded === undefined ? [] : [`“${label}” appears ${live.expanded ? "open" : "closed"}.`]),
      ...(live.enabled === undefined ? [] : [`“${label}” appears ${live.enabled ? "enabled" : "disabled"}.`]),
      ...(live.required ? [`“${label}” appears to be required.`] : []),
    ] : [];
    if (states.length) evidence.push({ schemaVersion: 1, kind: "observation", id: `L${i + 1}`, label, role: element.role, excerpt: states.join(" ") });
    if (i !== 0 || ranked[1]?.score === score) continue;
    if (stateQuestion) {
      const observation = /\b(open|closed|expanded|collapsed)\b/i.test(question) ? states.find(text => /appears (open|closed)/.test(text))
        : /\b(enabled|disabled|available)\b/i.test(question) ? states.find(text => /appears (enabled|disabled)/.test(text))
        : /\brequired\b/i.test(question) ? states.find(text => /required/.test(text))
        : states[0];
      if (observation) direct = /\bwhy\b/i.test(question) ? observation + " I can’t verify the reason from the interface." : observation;
      else fallback = `${about} I can’t verify its current state.`;
    } else {
      fallback = about;
    }
  }
  if (!ranked.length && /\b(?:this|that) (?:button|menu|field|filter|control)\b/i.test(question)) {
    fallback = "Which control do you mean? Share its label so I can help.";
  }
  if (!ranked.length && context.structure?.includes("dialog") && /\b(?:is|what)\b.*\bdialog\b.*\bopen\b/i.test(question)) {
    direct = "A dialog appears open on the current screen.";
  }
  const immutable = evidence.filter(item => item.kind === "interface");
  // A state question without a fresh matching signal may still use documentation
  // or approved interface metadata, but cannot assert that a control is visible.
  return { evidence: stateQuestion && !direct ? immutable : evidence, direct, fallback };
}
