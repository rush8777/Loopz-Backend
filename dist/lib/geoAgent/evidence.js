export function walkthroughStatus(context) {
    return `You’re on step ${context.step} of ${context.total} in the walkthrough.${context.state === "waiting" ? " The walkthrough is waiting for the next step." : ""}`;
}
export function providerEvidence(evidence) {
    const { schemaVersion, kind, id, excerpt } = evidence;
    const base = { schemaVersion, kind, id, excerpt };
    switch (evidence.kind) {
        case "document": return { ...base, title: evidence.citation.title, section: evidence.section };
        case "skill": return { ...base, name: evidence.name, intentExamples: evidence.intentExamples };
        case "interface":
        case "observation": return { ...base, label: evidence.label, role: evidence.role, context: evidence.context };
        case "walkthrough": return { ...base, ...evidence.context };
    }
}
export function plainEvidence(text) {
    return text.replace(/<[^>]*>/g, "").replace(/https?:\/\/\S+/gi, "").replace(/\[+\w\d+\]+/g, "").trim();
}
export function clipEvidence(text, limit) {
    if (text.length <= limit)
        return text;
    const complete = [...text.slice(0, limit + 1).matchAll(/[.!?](?=\s)/gu)].at(-1);
    return complete ? text.slice(0, complete.index + 1) : "";
}
function normalize(text) {
    return text.normalize("NFKC").toLowerCase().replace(/[.!?]$/, "")
        .replace(/\b(?:a|an|the)\s+/gu, "")
        .replace(/\p{L}{5,}/gu, word => /(?:ss|us|is)$/u.test(word) ? word : word.replace(/s$/u, ""))
        .replace(/\s+/g, " ").trim();
}
// Render only an approved evidence sentence, allowing articles and simple inflection.
// Require the whole sentence so a condition or negation cannot be removed from it.
export function supportsClaim(text, references) {
    const claim = normalize(text);
    if (!claim)
        return false;
    return references.every(evidence => {
        const approved = plainEvidence(evidence.excerpt);
        if (normalize(approved) === claim)
            return true;
        return approved.split(/(?<=[.!?])\s+|\n+/u)
            .some(sentence => normalize(sentence) === claim);
    });
}
//# sourceMappingURL=evidence.js.map