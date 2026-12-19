import type { NaturalLanguageSkill, SkillMetadata } from "./contracts.js";

export type RankedSkill = {
  id: string; versionId: string; name: string; metadata: SkillMetadata; similarity: number | null; workflow?: NaturalLanguageSkill | null;
};

const common = new Set("a an the my our i you do is are it of to in by and this that for can could would how what where please help me".split(" "));
const terms = (text: string) => [...new Set((text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  .filter(word => !common.has(word)).map(word => word.length > 4 && !/(?:ss|us|is)$/.test(word) ? word.replace(/s$/, "") : word))];

export function sameWithTypo(word: string, candidate: string) {
  if (Math.abs(word.length - candidate.length) > 1 || Math.min(word.length, candidate.length) < 4) return false;
  let index = 0;
  while (index < Math.min(word.length, candidate.length) && word[index] === candidate[index]) index++;
  if (index === Math.min(word.length, candidate.length)) return true;
  return word.length === candidate.length
    ? word.slice(index + 1) === candidate.slice(index + 1)
      || word[index] === candidate[index + 1] && word[index + 1] === candidate[index] && word.slice(index + 2) === candidate.slice(index + 2)
    : word.length > candidate.length ? word.slice(index + 1) === candidate.slice(index) : word.slice(index) === candidate.slice(index + 1);
}

export function rankSkills(query: string, candidates: RankedSkill[]) {
  const search = terms(query).slice(0, 24);
  return candidates.map(candidate => {
    const title = terms(candidate.name);
    const profile = terms([candidate.metadata.description, ...candidate.metadata.keywords, ...candidate.metadata.intentExamples].join(" "));
    const lexical = search.reduce((score, word) => score + (title.includes(word) ? 3 : profile.includes(word) ? 1
      : title.some(term => sameWithTypo(word, term)) ? 1 : profile.some(term => sameWithTypo(word, term)) ? 0.25 : 0), 0);
    const workflow = candidate.workflow;
    const objective = workflow ? terms(`${workflow.instructions} ${workflow.expectedOutcome}`) : [];
    const values = workflow?.scope.flatMap(rule => rule.allowedValues).flatMap(terms) ?? [];
    const relevance = search.reduce((score, word) => score + (objective.includes(word) ? 0.4 : 0) + (values.includes(word) ? 0.6 : 0), 0);
    return { ...candidate, score: lexical + relevance + Math.max(0, candidate.similarity ?? 0) };
  }).filter(skill => !search.length || skill.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
