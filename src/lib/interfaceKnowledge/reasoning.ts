import { resolveActionIntent } from "../geoAgent/intent.js";
import { canHighlight, isLocationQuestion } from "../geoAgent/highlight.js";
import type { GeoEvidence } from "../geoAgent/evidence.js";
import type { InterfaceDefinition, InterfaceObservation } from "./contracts.js";

export type ApprovedInterface = { name: string; definition: InterfaceDefinition; observation?: InterfaceObservation["elements"]; structure?: InterfaceObservation["structure"];
  related?: { name: string; route: string; definition: InterfaceDefinition }[];
};
const ignored = new Set("can i how do does where what is the a an my your please look find use need this that to in on from me for button screen page open now current here why thing something whereabouts".split(" "));
function nearWord(term: string, label: string) {
  if (term === label || term === label + "ment") return true;
  if (Math.min(term.length, label.length) < 4 || Math.abs(term.length - label.length) > 1) return false;
  const [short, long] = term.length <= label.length ? [term, label] : [label, term];
  const mismatch = [...short].findIndex((char, index) => char !== long[index]);
  if (mismatch < 0) return long.length === short.length + 1;
  return short.slice(mismatch + 1) === long.slice(mismatch + 1) && short.length === long.length ||
    short.length < long.length && short.slice(mismatch) === long.slice(mismatch + 1);
}

function words(text: string) {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length > 1 && !ignored.has(word)).map(word => word.length > 4 && !word.endsWith("ss") ? word.replace(/s$/, "") : word))];
}

export function interfaceEvidence(context: ApprovedInterface, question: string) {
  const [request, priorGoal] = question.split("\n", 2);
  const intent = resolveActionIntent(request);
  const primary = words(intent.target);
  const isExplicitTarget = intent.intent === "locate_element" && primary.length > 0;
  const terms = isExplicitTarget ? primary : words(request);
  const parentTerms = words(intent.parent);
  const sameTerms = (a: string[], b: string[]) => a.length === b.length && a.every(term => b.includes(term));
  const supportingTerms = words(priorGoal ?? "").filter(term => !terms.includes(term));
  const observations = new Map(context.observation?.map(element => [element.id, element]));
  const pages = [context, ...(context.related ?? [])];
  const matches = pages.flatMap(page => {
    const readable = page.definition.elements.filter(element => element.readable);
    return readable.map(element => {
      const label = words(element.label);
      const description = words(element.description);
      const parents = readable.filter(parent => parent.label === element.parentLabel && parent.id !== element.id);
      const parent = parents.length === 1 ? parents[0].label : undefined;
      const grouping = words([parent, page.name, element.container].filter(Boolean).join(" "));
      const scoreTerm = (term: string) => label.includes(term) ? 4 : description.includes(term) ? 2 : grouping.includes(term) ? 1 : 0;
      const score = terms.reduce((total, term) => total + scoreTerm(term), 0)
        + supportingTerms.reduce((total, term) => total + scoreTerm(term) * 0.5, 0);
      const exact = isExplicitTarget && (sameTerms(label, primary) ||
        !!parent && sameTerms([...new Set([...label, ...words(parent)])], primary));
      const approximate = isExplicitTarget && primary.every(term => label.some(word => nearWord(term, word)));
      const contextualRank = approximate ? 6 * primary.length : 0;
      const compatibleParent = !parentTerms.length || !!parent && sameTerms(words(parent), parentTerms);
      const compatibleRole = !intent.role || intent.role === element.role;
      const relevant = !isExplicitTarget || compatibleParent && compatibleRole &&
        (exact || approximate || !parentTerms.length && primary.some(term => label.includes(term)) && primary.every(term => label.includes(term) || description.includes(term)));
      const destination = context.related?.find(related => related.route === element.destination)?.name;
      return { element, page: page.name, current: page === context, parent, destination, score: relevant ? score + (exact ? 100 : contextualRank) : 0, exact, live: page === context ? observations.get(element.id) : undefined };
    });
  }).filter(match => match.score >= 4).sort((a, b) => b.score - a.score);
  const ranked = matches.slice(0, 4);
  const evidence: GeoEvidence[] = [];
  let direct: string | undefined;
  let fallback: string | undefined;
  const stateQuestion = /\b(open|closed|expanded|collapsed|disabled|enabled|required|available|visible|on my screen)\b/i.test(request)
    && /^(?:is|are|why|which|what)\b/i.test(request.trim());
  for (const [i, { element, live, score, page, parent, destination }] of ranked.entries()) {
    const label = element.label;
    const region = element.region?.replace(/^top-/, "upper ");
    const location = region ? ` in the ${region}` : "";
    const about = [
      `On the ${page} page, look for “${label}”${parent ? ` under “${parent}”` : ""}${location}.`,
      destination ? `“${label}” links to the ${destination} page.` : undefined,
      element.description,
    ].filter(Boolean).join(" ");
    evidence.push({ schemaVersion: 1, kind: "interface", id: `I${i + 1}`, excerpt: about, label, role: element.role,
      context: { page, parent, region: element.region, destination } });
    const states = live ? [
      `“${label}” appears on the current screen.`,
      ...(live.position ? [`“${label}” is currently in the ${live.position.replace(/^top-/, "upper ")}.`] : []),
      ...(live.expanded === undefined ? [] : [`“${label}” appears ${live.expanded ? "open" : "closed"}.`]),
      ...(live.enabled === undefined ? [] : [`“${label}” appears ${live.enabled ? "enabled" : "disabled"}.`]),
      ...(live.required ? [`“${label}” appears to be required.`] : []),
    ] : [];
    if (states.length) evidence.push({ schemaVersion: 1, kind: "observation", id: `L${i + 1}`, label, role: element.role, excerpt: states.join(" "), context: { page, position: live?.position } });
    if (i !== 0 || ranked[1]?.score === score) continue;
    if (stateQuestion) {
      const observation = /\b(open|closed|expanded|collapsed)\b/i.test(request) ? states.find(text => /appears (open|closed)/.test(text))
        : /\b(enabled|disabled|available)\b/i.test(request) ? states.find(text => /appears (enabled|disabled)/.test(text))
        : /\brequired\b/i.test(request) ? states.find(text => /required/.test(text))
        : states[0];
      if (observation) direct = /\bwhy\b/i.test(request) ? observation + " I can’t verify the reason from the interface." : observation;
      else fallback = `${about} I can’t verify its current state.`;
    } else {
      fallback = about;
    }
  }
  if (!ranked.length && /\b(?:this|that) (?:button|menu|field|filter|control)\b/i.test(request)) {
    fallback = "Which control do you mean? Share its label so I can help.";
  }
  if (!ranked.length && context.structure?.includes("dialog") && /\b(?:is|what)\b.*\bdialog\b.*\bopen\b/i.test(request)) {
    direct = "A dialog appears open on the current screen.";
  }
  const immutable = evidence.filter(item => item.kind === "interface");
  // A state question without a fresh matching signal may still use documentation
  // or approved interface metadata, but cannot assert that a control is visible.
  const best = ranked[0];
  const canOffer = (candidate: typeof best) => candidate?.current && canHighlight(candidate.element) && candidate.live?.enabled !== false;
  const exactCurrent = matches.filter(candidate => candidate.exact && candidate.current);
  const unique = !!best && best.score > (ranked[1]?.score ?? 0) && exactCurrent.length <= 1;
  const highlight = !intent.rejected && !stateQuestion && isLocationQuestion(request) && unique
    && (!isExplicitTarget || best.exact) && canOffer(best) ? best.element.id : undefined;
  const ambiguous = isExplicitTarget && best?.exact && !unique;
  const candidates = intent.rejected || intent.explanationOnly || stateQuestion || ambiguous || !context.definition.liveEnabled ? [] : ranked.flatMap((candidate, index) =>
    canOffer(candidate) && matches.filter(other => other.current && other.element.label === candidate.element.label &&
      other.element.role === candidate.element.role && other.parent === candidate.parent).length === 1
      ? [{ id: candidate.element.id, ref: `I${index + 1}`, liveRef: `L${index + 1}`, name: candidate.element.label, parent: candidate.parent }] : []);
  const choices = ambiguous ? exactCurrent.slice(0, 3).map(candidate => ({ label: candidate.element.label, parent: candidate.parent })) : [];
  return { highlight, candidates, choices, ambiguous, missingTarget: isExplicitTarget && !best, approximateTarget: isExplicitTarget && !!best && !best.exact, evidence: stateQuestion && !direct ? immutable : evidence, direct, fallback };
}
