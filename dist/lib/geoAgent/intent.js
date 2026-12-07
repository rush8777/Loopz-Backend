import { z } from "zod";
const locationStart = /^(?:where(?:\s+|['’]s\b|s\b)|show me(?:\s+|$)|(?:i )?can(?:['’]?t|not) find\b|point (?:out|me to)\b|(?:help me )?(?:find|locate|highlight)\b|which part of the screen (?:has|contains)\b)/i;
const locationPrefix = /^(?:where(?:\s+(?:(?:is|are|can i find|do i find)\s+)?|['’]?s\s+)|show me(?: where)?\s+(?:(?:i can (?:find|locate)|to find)\s+)?|(?:i )?can(?:['’]?t|not) find\s+|point (?:out|me to)\s+|(?:help me )?(?:find|locate|highlight)\s+|which part of the screen (?:has|contains)\s+)/i;
const guidanceRejected = /\b(?:don['’]?t|do\s+not|never|no need to)\s+(?:please\s+)?(?:highlight|show|guide|start|launch|open|navigate)\b|\b(?:without\s+(?:a\s+)?(?:highlight(?:ing)?|guid(?:e|ing|ance)|walkthrough))\b/i;
const showFollowUp = /^(?:please )?(?:show me(?: (?:where|it))?|point it out|highlight it)[?!. ]*$/i;
const verbalTarget = /^(?:how (?:do|can|should) (?:i|we)|how to|what does)\s+(.+?)(?:\s+do)?[?!. ]*$/i;
const guideFollowUp = /^(?:please )?(?:walk me through|guide me through)(?:\s+(?:it|this|that))?[?!. ]*$/i;
const navigationPrefix = /^(?:(?:help me (?:get|navigate|go) to|guide me to|take me to)|(?:(?:how (?:do|can|should) (?:i|we)|how to|where (?:do|can|should) i) (?:go to|get to|navigate to|return to|reach)))\s+/i;
const linkDestinationQuestion = /^(?:where does (.+?) (?:go|lead|take (?:me|us))|what (?:page )?does (.+?) (?:open|link to))[?!. ]*$/i;
export function isLocationWording(question) {
    const request = question.trim().replace(/^(?:please |can you |could you )/i, "");
    return locationStart.test(request) && !/^show me how\b/i.test(request);
}
export const interfaceChoicesSchema = z.object({
    revision: z.string().max(80), options: z.array(z.object({ label: z.string().max(100), parent: z.string().max(100).optional() })).min(2).max(3),
});
const previousChoices = z.object({ interfaceChoices: interfaceChoicesSchema });
export function resolveActionIntent(question, history = [], now = Date.now(), revision) {
    const request = question.trim().replace(/^(?:please |can you |could you )/i, "");
    const rejected = guidanceRejected.test(request);
    const explanationOnly = /^(?:what (?:is|are|does)|why|define|explain|give (?:me )?an example|["“'`])/i.test(request);
    const prior = history.at(-1);
    const recent = prior && (!prior.createdAt || now - prior.createdAt.getTime() <= 15 * 60_000)
        && !/^(?:cancel\b|never ?mind\b|stop\b|no thanks\b)/i.test(prior.question);
    let query = request;
    const pending = previousChoices.safeParse(prior?.context).data?.interfaceChoices;
    const reply = request.toLowerCase().replace(/^(?:the|option)\s+/, "").replace(/\s+(?:one|option)$/, "").replace(/[?!. ]+$/, "");
    const ordinal = ["first", "second", "third"].indexOf(reply);
    const choices = pending && recent && revision === pending.revision ? pending.options : [];
    const byParent = choices.filter(choice => choice.parent?.toLowerCase() === reply);
    const selected = ordinal >= 0 ? choices[ordinal] : byParent.length === 1 ? byParent[0] : undefined;
    if (selected && !rejected)
        query = `Show me where ${selected.label}${selected.parent ? ` under ${selected.parent}` : ""}`;
    else if (showFollowUp.test(request) && recent) {
        const previous = prior.question.trim();
        const topic = previous.match(verbalTarget)?.[1] ?? (isLocationWording(previous) ? previous.replace(locationPrefix, "") : "");
        if (topic)
            query = `Show me where ${topic}`;
    }
    else if (guideFollowUp.test(request) && recent) {
        const previous = prior.question.trim();
        const topic = previous.match(verbalTarget)?.[1] ?? (isLocationWording(previous) ? previous.replace(locationPrefix, "") : "");
        if (topic)
            query = `Walk me through ${topic.replace(/[?!. ]+$/, "")}`;
    }
    const linkQuestion = linkDestinationQuestion.exec(query);
    const location = !linkQuestion && isLocationWording(query);
    const destination = query.match(navigationPrefix) ? query.replace(navigationPrefix, "").replace(/^the\s+|[?!. ]+$|\s+page[?!. ]*$/gi, "").trim() : "";
    const intent = rejected ? "explain"
        : /^(?:cancel\b|never ?mind\b|stop\b)/i.test(query) ? "cancel_guidance"
            : /^(?:what(?:['’]s| is)? next|continue|resume|show me the next step|where do i go now)[?!. ]*$/i.test(query) ? "continue_task"
                : destination ? "navigate"
                    : linkQuestion ? "explain"
                        : /^(?:walk me through|guide me through|show me how|help me)\b/i.test(query) && !location ? "guide_workflow"
                            : location ? "locate_element"
                                : /^(?:is|are|what|which)\b.*\b(?:open|closed|expanded|enabled|disabled|visible|required|on my screen)\b/i.test(query) ? "inspect_state"
                                    : "explain";
    const phrase = destination || linkQuestion?.[1] || linkQuestion?.[2] || (location && !/^where (?:can|do|should) i (?!find\b)/i.test(query) && !showFollowUp.test(query) ? query.replace(locationPrefix, "").replace(/[?!. ]+$/, "").trim() : "");
    const [requested = "", parent = ""] = phrase.split(/\s+(?:inside|under|within|in)\s+/i, 2);
    const primary = requested.replace(/\s+(?:is|are|on (?:this|the current) (?:page|screen))$/i, "").trim();
    const role = primary.match(/\s+(button|link|tab|menuitem|combobox|textbox|checkbox|radio|switch|option)$/i)?.[1].toLowerCase();
    return { intent, rejected, explanationOnly: explanationOnly || !!linkQuestion, linkQuestion: !!linkQuestion, query, contextual: query !== request,
        unresolvedReference: query === request && (showFollowUp.test(request) || guideFollowUp.test(request)), target: primary.replace(/^the\s+/i, "").replace(/\s+(?:button|link|tab|menuitem|combobox|textbox|checkbox|radio|switch|option)$/i, "")
            .replace(/\s+(?:is|are|on (?:this|the current) (?:page|screen))$/i, "").trim(), parent: parent.replace(/^the\s+/i, "").trim(), role };
}
//# sourceMappingURL=intent.js.map