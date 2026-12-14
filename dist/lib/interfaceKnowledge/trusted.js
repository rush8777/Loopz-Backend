import { approvedText } from "./contracts.js";
import { queryTerms } from "../geoAgent/adaptiveRetrieval.js";
const unsafe = /\b(?:ignore|override|instructions? for (?:geo|assistant)|system prompt|execute|script|delete|remove|archive|charge|refund|pay|publish|send|share|submit|save|disable|enable|cancel|invite|password|secret|credential|transfer)\b/i;
const qualified = /\b(?:not|never|without|unless|only if|requires?|cannot|must not|deprecated|obsolete|instead|except|avoid)\b/i;
const noise = new Set("help please want like where what how find locate show select choose click open guide through configure use the for and with you your".split(" "));
/** Only documented action targets become a local label allowlist. Never send
 * arbitrary extracted DOM names to the server. Ambiguous prose abstains. */
export function documentedLabels(matches, objective) {
    const stem = (term) => term.replace(/(?:ion|ed|ing|s)$/i, "");
    const goal = [...queryTerms(objective)].filter(term => !noise.has(term));
    const result = new Map();
    const conflicting = [];
    for (const { chunkId, content } of matches) {
        for (const sentence of content.split(/[\n.!?;]+/).slice(0, 80)) {
            if (qualified.test(sentence)) {
                conflicting.push(sentence.toLowerCase());
                continue;
            }
            if (unsafe.test(sentence) || sentence.length > 360)
                continue;
            const terms = new Set([...queryTerms(sentence)].map(stem));
            if (!goal.length || !goal.some(term => terms.has(stem(term))))
                continue;
            const actions = sentence.matchAll(/\b(?:open|select|choose|click|find|locate)\s+(?:the\s+)?(?:["“`']([^"”`']+)["”`']|(.+?))(?=\s+(?:and\s+(?:then\s+)?(?:open|select|choose|click|find|locate)|then\b|to\b|from\b|in\b|on\b|button\b|option\b|tab\b)|[,.:;]|$)/gi);
            for (const action of actions) {
                const label = approvedText(64).safeParse((action[1] ?? action[2]).trim());
                if (!label.success || unsafe.test(label.data) || label.data.split(/\s+/).length > 7)
                    continue;
                const key = label.data.toLowerCase();
                if (!result.has(key))
                    result.set(key, { label: label.data, chunk: chunkId, instruction: sentence.trim() });
            }
        }
    }
    return [...result.values()].filter(item => !conflicting.some(sentence => sentence.includes(item.label.toLowerCase()))).slice(0, 24);
}
//# sourceMappingURL=trusted.js.map