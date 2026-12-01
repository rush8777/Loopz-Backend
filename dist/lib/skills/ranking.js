const groups = {
    create: ["create", "make", "add", "start", "generate", "new", "open"],
    edit: ["edit", "modify", "change", "update", "adjust", "revise"],
    download: ["download", "save", "export", "extract", "retrieve"],
    invite: ["invite", "onboard", "invitation"],
    connect: ["connect", "link", "integrate", "install", "attach"],
    configure: ["configure", "setup", "customize", "set"],
    delete: ["delete", "remove", "erase", "purge", "destroy", "clear", "wipe"],
    cancel: ["cancel", "void", "disable", "disconnect", "revoke"],
};
const equivalents = Object.fromEntries(Object.entries(groups).flatMap(([action, aliases]) => aliases.map(alias => [alias, action])));
const terms = {
    billings: "invoice", billing: "invoice", bill: "invoice", billed: "invoice", charge: "invoice", invoicing: "invoice",
    teammate: "member", colleague: "member", user: "member", coworker: "member",
    privilege: "role", permission: "role", access: "role",
    alert: "notification", email: "notification", reminder: "notification",
    app: "integration", connector: "integration", plugin: "integration",
    analytics: "report", dashboard: "report", reporting: "report",
    preferences: "settings", preference: "settings", organisation: "workspace", organization: "workspace",
    initiative: "project", recurring: "recurring", scheduled: "recurring", repeat: "recurring", collaborator: "member", integration: "integration",
    workspace: "workspace", project: "project", report: "report", member: "member", invoice: "invoice", notification: "notification", role: "role",
};
const ignored = new Set("i me my our we the a an your this that them it is are am please help do how want need would can could should show where to for with you in of on from and by into first get customer client account up me again some someone people their existing current one already details way product".split(" "));
const known = [...new Set([...Object.keys(equivalents), ...Object.keys(terms), ...Object.values(terms)])];
const actionNames = new Set(Object.keys(groups));
const auxiliary = new Set(["settings", "team"]);
function sameWithTypo(word, candidate) {
    if (Math.abs(word.length - candidate.length) > 1 || word.length < 5)
        return false;
    let index = 0;
    while (index < Math.min(word.length, candidate.length) && word[index] === candidate[index])
        index++;
    return word.length === candidate.length
        ? word.slice(index + 1) === candidate.slice(index + 1)
            || word[index] === candidate[index + 1] && word[index + 1] === candidate[index] && word.slice(index + 2) === candidate.slice(index + 2)
        : word.length > candidate.length ? word.slice(index + 1) === candidate.slice(index) : word.slice(index) === candidate.slice(index + 1);
}
function normalize(text, preferredActions) {
    const result = new Set();
    text = text.replace(/\ba copy of\b/gi, "").replace(/\bset up\b/gi, "setup").replace(/\bnew\b(?=\s+(?:alerts?|emails?|roles?|settings?)\b)/gi, "");
    if (/\b(?:bill|charge|invoice)\s+(?:(?:a|the|my|our)\s+)?(?:customer|client)\b/i.test(text))
        result.add("create");
    for (let word of (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 90)) {
        if (ignored.has(word))
            continue;
        if (word.length > 4 && word.endsWith("s") && !terms[word] && word !== "settings")
            word = word.slice(0, -1);
        if (!result.size && preferredActions && !terms[word] && !equivalents[word] && !preferredActions.has(word)) {
            const matches = [...preferredActions].filter(action => sameWithTypo(word, action));
            if (matches.length === 1)
                word = matches[0];
        }
        if (!terms[word] && !equivalents[word] && !known.includes(word) && !preferredActions?.has(word)) {
            const matches = known.filter(candidate => sameWithTypo(word, candidate)).map(candidate => terms[candidate] ?? equivalents[candidate] ?? candidate);
            if (matches.length && new Set(matches).size === 1)
                word = matches[0];
        }
        result.add(terms[word] ?? equivalents[word] ?? word);
    }
    return result;
}
export const skillClarificationPrefix = "Which of these would you like help with? ";
export function clarificationChoice(question, previousAnswer) {
    if (!previousAnswer?.startsWith(skillClarificationPrefix))
        return undefined;
    const reply = question.toLowerCase().trim().replace(/[.!?]+$/, "");
    if (!reply)
        return undefined;
    const choices = previousAnswer.slice(skillClarificationPrefix.length).replace(/\.$/, "").split(" / ");
    const matches = choices.filter(choice => choice.toLowerCase() === reply || choice.toLowerCase().split(/\s+/, 1)[0] === reply);
    return matches.length === 1 ? matches[0] : undefined;
}
export function contextualSkillQuery(question, previous) {
    return previous && /^(?:yes[, ]+)?(?:can you |could you |please )?(?:show me(?: how)?|walk me through (?:it|that)|how do i do (?:it|that)|what(?:'s| is) next)[?.! ]*$/i.test(question.trim())
        ? previous.slice(0, 1000) : question;
}
function affirmativeRequest(question) {
    const correction = question.match(/\b(?:but|instead[,;:]?|(?:i (?:want|need|would like) to))\s+([^.!?]+)[.!?]*$/i);
    const negation = /\b(?:do not|don['’]t|does not|doesn['’]t|must not|never|not)\b/i;
    if (negation.test(question)) {
        const [, positive] = question.match(/\b(?:rather than|instead of)\b([\s\S]*)$/i) ?? [];
        if (positive !== undefined) {
            const before = question.slice(0, question.length - positive.length).replace(/\b(?:rather than|instead of)\b\s*$/i, "");
            return before.trim() && !negation.test(before) ? before.trim() : undefined;
        }
        if (correction?.[1] && !negation.test(correction[1])) {
            const prior = question.slice(0, correction.index);
            const referent = prior.match(/\b(?:the|an?|my|our|this|that)\s+([\p{L}\p{N} -]{1,80})[;, .]*$/iu)?.[1]?.trim();
            return referent ? correction[1].replace(/\b(?:it|them)\b/i, referent) : correction[1];
        }
        return undefined;
    }
    if (correction?.[1] && /\b(?:instead of|rather than)\b/i.test(correction[1])) {
        return correction[1].split(/\b(?:instead of|rather than)\b/i)[0].trim();
    }
    return question.split(/\b(?:rather than|instead of)\b/i)[0].trim();
}
export function rankSkills(question, candidates, max = 5, threshold = 0.57) {
    const affirmative = affirmativeRequest(question);
    if (!affirmative)
        return { ranked: [], decision: { schemaVersion: 1, decision: "insufficient_evidence" } };
    question = affirmative;
    const profiles = candidates.map(candidate => ({
        candidate, name: normalize(candidate.name),
        intents: candidate.metadata.intentExamples.map(intent => normalize(intent)),
    }));
    // Approved imperative names and examples supply task vocabulary for this shortlist.
    const localActions = new Set(profiles.flatMap(({ name, intents }) => [name, ...intents]
        .filter(words => words.size >= 2).map(words => [...words][0])));
    const task = (term) => {
        if (actionNames.has(term) || localActions.has(term))
            return term;
        const matches = [...localActions].filter(action => sameWithTypo(term, action));
        return matches.length === 1 ? matches[0] : undefined;
    };
    const query = normalize(question, localActions);
    const queryTerms = [...query];
    // Use the leading term for unfamiliar imperative actions. Known actions also
    // help with phrases such as “send an invitation”.
    const first = task(queryTerms[0] ?? "");
    const sharedTasks = queryTerms.filter(term => actionNames.has(term));
    const actions = first ? [first] : sharedTasks;
    const explicitMulti = /\b(?:and|or|then)\s+(?:(?:also|please|to)\s+)?([\p{L}]+)\b/giu;
    for (const match of question.matchAll(explicitMulti)) {
        const term = [...normalize(match[1])][0];
        const action = term && task(term);
        if (action && !actions.includes(action))
            actions.push(action);
    }
    const objects = queryTerms.filter(term => !auxiliary.has(term)
        && !actionNames.has(term) && !actions.includes(term) && !(first && term === queryTerms[0])
        && !["then", "also", "or"].includes(term));
    const informational = /^\s*(?:what (?:is|are|does|can)|what's|define|why\b|how (?:much|many|long|often)|who (?:is|can|has)|where (?:is|are)|when (?:is|are|does))\b/i.test(question);
    const unsafe = /\b(bulk|mass|every|all)\b/i.test(question) && actions.some(action => action === "delete" || action === "cancel");
    if (informational || unsafe)
        return { ranked: [], decision: { schemaVersion: 1, decision: informational ? "answer_only" : "insufficient_evidence" } };
    const scored = profiles.flatMap(({ candidate, name, intents }) => {
        const profile = normalize([candidate.name, candidate.metadata.description, ...candidate.metadata.keywords, ...candidate.metadata.intentExamples].join(" "));
        const candidateAction = [...name].find(term => actionNames.has(term)) ?? [...name][0];
        const approvedActions = new Set([candidateAction, ...intents.map(intent => [...intent][0])]);
        if (actions.length && !actions.some(action => approvedActions.has(action)))
            return [];
        if (candidateAction && ["delete", "cancel"].includes(candidateAction) && !actions.includes(candidateAction))
            return [];
        if (query.has("recurring") !== name.has("recurring") && (query.has("recurring") || actions.length))
            return [];
        const matches = objects.filter(term => profile.has(term) || [...profile].some(word => sameWithTypo(term, word)));
        const exactTitleTerms = objects.filter(term => name.has(term));
        const titleMatches = exactTitleTerms.length ? exactTitleTerms
            : objects.filter(term => [...name].some(word => sameWithTypo(term, word)));
        const similarity = candidate.similarity ?? 0;
        if (!objects.length || !matches.length && similarity < 0.74)
            return [];
        const lexical = matches.length / objects.length;
        // Keep exact role, task and qualifier matches ahead of related descriptions.
        const title = titleMatches.length / objects.length;
        const score = 0.55 * lexical + 0.25 * title + 0.15 * Math.max(0, similarity) + (actions.length ? 0.15 : 0);
        const exactTask = score >= threshold && query.size >= 2 && [name, ...intents]
            .some(intent => intent.size === query.size && queryTerms.every(term => intent.has(term)));
        return [{ ...candidate, score, exactTask }];
    }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const ranked = scored.slice(0, max);
    const relevant = ranked.filter(candidate => candidate.score >= threshold);
    const [best, next] = relevant;
    const exact = relevant.filter(candidate => candidate.exactTask);
    const winner = actions.length > 1 ? undefined : exact.length === 1 ? exact[0]
        : actions.length === 1 && best && (!next || best.score - next.score >= 0.09) ? best : undefined;
    if (winner) {
        const decision = {
            schemaVersion: 1, decision: "recommend_skill", skillId: winner.id, skillVersionId: winner.versionId,
            reason: "The requested workflow matches the approved skill metadata.",
        };
        return { ranked, decision };
    }
    const choices = actions.length > 1 ? relevant : exact.length > 1 ? exact : relevant.filter(candidate => best && best.score - candidate.score < 0.09);
    const clarification = [...new Map(choices.map(candidate => [candidate.name, candidate])).values()].slice(0, 3);
    const decision = { schemaVersion: 1, decision: clarification.length > 1 ? "clarify" : "insufficient_evidence" };
    return { ranked, decision, ...(decision.decision === "clarify" ? { clarification } : {}) };
}
//# sourceMappingURL=ranking.js.map