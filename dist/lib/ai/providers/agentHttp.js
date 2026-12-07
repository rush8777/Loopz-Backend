import { AiAgentProviderError } from "./types.js";
export async function agentHttp(fetcher, endpoint, headers, payload, input) {
    let response;
    try {
        response = await fetcher(endpoint, { method: "POST", headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(payload), signal: input.signal });
    }
    catch {
        input.signal.throwIfAborted();
        throw new AiAgentProviderError("network");
    }
    const body = await response.json().catch(() => null);
    input.signal.throwIfAborted();
    if (!response.ok) {
        const error = body?.error;
        const detail = [error?.code, error?.type, error?.message].filter(value => typeof value === "string").join(" ");
        if (/insufficient_quota|credit.balance|spend.limit|billing|quota exhausted/i.test(detail))
            throw new AiAgentProviderError("quota");
        if (response.status === 429)
            throw new AiAgentProviderError("rate_limit");
        if (response.status === 401 || response.status === 403)
            throw new AiAgentProviderError("credentials");
        if (response.status === 400 && /(?:tools|function.calling|function.declaration).*(?:unsupported|not supported)|(?:unsupported|not supported).*(?:tools|function.calling)/i.test(detail))
            throw new AiAgentProviderError("unsupported_tools");
        if (response.status === 400 || response.status === 404)
            throw new AiAgentProviderError("configuration");
        throw new AiAgentProviderError("unavailable");
    }
    if (!body || typeof body !== "object")
        throw new AiAgentProviderError("invalid_response");
    return body;
}
export function uniqueCalls(ids) {
    if (new Set(ids).size !== ids.length)
        throw new AiAgentProviderError("invalid_response");
}
export function providerTokens(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
//# sourceMappingURL=agentHttp.js.map