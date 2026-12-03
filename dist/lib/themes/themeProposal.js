import { editTheme, ThemeProposalError } from "./designSystem.js";
export class ThemeRunError extends Error {
    code;
    status;
    issues;
    constructor(code, status, message, issues = []) {
        super(message);
        this.code = code;
        this.status = status;
        this.issues = issues;
    }
}
function providerFailure(error) {
    const { code, message } = error instanceof Error ? error : { code: "", message: "" };
    const reason = code || message;
    if (/^(?:credit_balance_exhausted|insufficient_quota|.*(?:spend|usage)_limit_exceeded|billing_hard_limit_reached)$/.test(reason)) {
        return new ThemeRunError("provider_quota", 503, "The AI provider’s credits or quota are exhausted.");
    }
    if (/^(?:invalid_api_key|invalid_auth|permission_denied|vertex_missing_access_token|(?:openai|gemini|vertex)_http_40[13])$/.test(reason)) {
        return new ThemeRunError("provider_auth", 503, "The AI provider rejected its credentials or permissions.");
    }
    if (/^(?:rate_limit_exceeded|openai_rate_limited|(?:openai|gemini|vertex)_http_429)$/.test(reason)) {
        return new ThemeRunError("provider_rate_limit", 429, "The AI provider is rate-limiting requests. Try again shortly.");
    }
    if (/^(?:invalid_request_error|model_not_found|(?:openai|gemini|vertex)_http_40[04])$/.test(reason)) {
        return new ThemeRunError("provider_configuration", 503, "The configured AI model rejected the request. Check the provider and model settings.");
    }
    if (/^(?:openai|gemini|vertex)_empty_response$/.test(reason)) {
        return new ThemeRunError("model_empty_response", 502, "The AI provider returned an empty design.");
    }
    return new ThemeRunError("provider_unavailable", 502, "The AI provider could not complete the generation request.");
}
export async function runThemeProposal(input) {
    const { provider, tokens, prompt, scope, signal } = input;
    const started = performance.now();
    const maxCalls = 3;
    let repair;
    let previousSignature = "";
    let usedTokens = 0;
    for (let attempt = 1; attempt <= maxCalls; attempt++) {
        signal.throwIfAborted();
        if (!await input.canGenerate())
            throw new ThemeRunError("ai_daily_limit", 429, "This workspace has reached its daily AI allowance.");
        signal.throwIfAborted();
        input.progress?.(attempt === 1 ? "generating" : "repairing", attempt);
        signal.throwIfAborted();
        let generated;
        try {
            generated = await editTheme(provider, tokens, prompt, scope, signal, input.history, input.image, repair);
        }
        catch (error) {
            await input.record({ text: "", provider: provider.name, model: provider.model,
                usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
            signal.throwIfAborted();
            throw providerFailure(error);
        }
        await input.record(generated.result);
        usedTokens += generated.result.usage.totalTokens;
        signal.throwIfAborted();
        input.progress?.("validating", attempt);
        let diagnostics;
        let preserved;
        try {
            const proposal = generated.proposal();
            let preview = { state: "unavailable" };
            if (input.inspect && !proposal.noChange && proposal.editedWidgets.length) {
                input.progress?.("inspecting", attempt);
                preview = await input.inspect(proposal);
                signal.throwIfAborted();
            }
            const { widgetChanges, ...publicProposal } = proposal;
            if (preview.state !== "failed")
                return { ...publicProposal, verification: {
                        requirements: proposal.requirements, preview: preview.state, attempts: attempt, usedTokens, elapsedMs: Math.round(performance.now() - started),
                    } };
            diagnostics = preview.issues;
            preserved = Object.fromEntries(Object.entries(widgetChanges).filter(([id]) => !diagnostics.some(issue => issue.widget === id)));
        }
        catch (error) {
            if (!(error instanceof ThemeProposalError))
                throw error;
            diagnostics = error.diagnostics;
            preserved = { ...repair?.preserved, ...error.preserved };
        }
        const signature = diagnostics.map(issue => [issue.stage, issue.code, issue.widget, issue.path, issue.selector, issue.property, issue.value].join("|")).sort().join("\n");
        if (attempt === maxCalls || previousSignature === signature) {
            const issue = diagnostics[0];
            const code = issue.stage === "preview" ? "preview_check_failed" : issue.stage === "scope" ? "theme_scope_mismatch"
                : issue.code === "incomplete_output" ? "model_output_truncated" : issue.stage === "requirements" ? "requirements_unmet" : "design_invalid";
            const property = issue.property && /^[a-z-]{1,32}$/.test(issue.property) ? `Property ${issue.property}. ` : "";
            throw new ThemeRunError(code, 502, property + issue.message, diagnostics);
        }
        previousSignature = signature;
        repair = { candidate: generated.result.text.slice(0, 32_000), diagnostics, preserved };
    }
    throw new Error("Theme proposal ended outside its attempt budget.");
}
//# sourceMappingURL=themeProposal.js.map