import { GoogleAuth } from "google-auth-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiProvider } from "../src/lib/ai/providers/openai.js";
import { GeminiApiProvider } from "../src/lib/ai/providers/gemini.js";
import { VertexAiProvider } from "../src/lib/ai/providers/vertex.js";
import type { AiAgentInput, AiAgentResult } from "../src/lib/ai/providers/types.js";

const input = (): AiAgentInput => ({ system: "Return JSON after using the native tools.", messages: [{ role: "user", text: "Where is Billing?" }],
  tools: [{ name: "search_interface", description: "Search published controls", parameters: { type: "object", properties: { query: { type: "string" } } } }],
  signal: new AbortController().signal, finalOnly: false, maxOutputTokens: 400 });
const followUp = (base: AiAgentInput, turn: AiAgentResult): AiAgentInput => ({ ...base, finalOnly: true, messages: [...base.messages,
  { role: "assistant", text: turn.text, calls: turn.calls, native: turn.native },
  { role: "tools", results: turn.calls.map(call => ({ call, result: { items: [] } })) },
] });

afterEach(() => vi.restoreAllMocks());

describe("native Geo tool protocol", () => {
  it("uses OpenAI native calls, returns structured errors for invalid arguments and accounts for usage", async () => {
    const calls = [{ id: "call_billing", type: "function", function: { name: "search_interface", arguments: '{"query":"Billing"}' } },
      { id: "call_invalid", type: "function", function: { name: "search_interface", arguments: "{" } }];
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: calls } }],
        usage: { prompt_tokens: 35, completion_tokens: 12, total_tokens: 47 } }))
      .mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"lines":[]}' } }],
        usage: { prompt_tokens: 70, completion_tokens: 6, total_tokens: 76 } }));
    const provider = new OpenAiProvider("gpt-5-mini", "mock", "minimal", fetcher);
    const options = input();
    const turn = await provider.agentTurn(options);
    expect(turn).toMatchObject({ calls: [{ id: "call_billing", arguments: { query: "Billing" } }, { id: "call_invalid", arguments: undefined }],
      finishReason: "tool_calls", usage: { totalTokens: 47 } });
    const final = await provider.agentTurn(followUp(options, turn));
    expect(final).toMatchObject({ text: '{"lines":[]}', finishReason: "stop", usage: { totalTokens: 76 } });
    const first = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    const second = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
    expect(first).toMatchObject({ tool_choice: "auto", tools: [{ function: { name: "search_interface" } }] });
    expect(second).toMatchObject({ tool_choice: "none", messages: [expect.anything(), expect.anything(),
      { role: "assistant", tool_calls: calls }, { role: "tool", tool_call_id: "call_billing" }, { role: "tool", tool_call_id: "call_invalid" }] });
  });

  it.each(["gemini", "vertex"] as const)("round-trips native %s call ids, unsigned calls and thought signatures", async name => {
    const original = [
      { functionCall: { id: "provider-id", name: "search_interface", args: { query: "Billing" } }, thoughtSignature: "signed-context" },
      { functionCall: { name: "search_interface", args: { query: "Invoices" } } },
    ];
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: original }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12, thoughtsTokenCount: 3, totalTokenCount: 55 } }))
      .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: "private model thought", thought: true },
        { text: '{"lines":[]}' }] }, finishReason: "STOP" }] }));
    vi.spyOn(GoogleAuth.prototype, "getClient").mockResolvedValue({ getAccessToken: async () => ({ token: "fixture" }) } as never);
    const provider = name === "gemini" ? new GeminiApiProvider("gemini-3-flash", "fixture", fetcher)
      : new VertexAiProvider("gemini-3-flash", "fixture", "global", fetcher);
    const options = input();
    const turn = await provider.agentTurn(options);
    expect(new Set(turn.calls.map(call => call.id)).size).toBe(2);
    expect(turn.usage).toMatchObject({ completionTokens: 15, totalTokens: 55 });
    expect((await provider.agentTurn(followUp(options, turn))).text).toBe('{"lines":[]}');
    const second = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
    expect(second).toMatchObject({ contents: [
      { role: "user" }, { role: "model", parts: original }, { role: "user", parts: [
        { functionResponse: { id: "provider-id", name: "search_interface", response: { items: [] } } },
        { functionResponse: { name: "search_interface", response: { items: [] } } },
      ] },
    ] });
    expect(second.contents[2].parts[1].functionResponse).not.toHaveProperty("id");
  });

  it.each([
    [400, { message: "Function calling is not supported by this model" }, "unsupported_tools"],
    [401, { message: "credential fixture" }, "credentials"],
    [429, { code: "insufficient_quota" }, "quota"],
    [429, { message: "rate" }, "rate_limit"],
    [200, { result: "malformed" }, "invalid_response"],
  ] as const)("normalizes HTTP %s protocol errors as %s", async (status, error, code) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error }, { status }));
    const provider = new OpenAiProvider("gpt-5-mini", "fixture", "minimal", fetcher);
    await expect(provider.agentTurn(input())).rejects.toMatchObject({ code, message: code });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("propagates the provider deadline without retrying", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>(async (_url, options) => new Promise((_, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    }));
    const provider = new GeminiApiProvider("gemini-3-flash", "fixture", fetcher);
    const pending = provider.agentTurn({ ...input(), signal: controller.signal });
    controller.abort(new DOMException("deadline", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
