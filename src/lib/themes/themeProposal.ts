import type { AiGenerateInput, AiGenerateResult, AiProvider } from "../ai/providers/types.js";
import { editTheme, ThemeProposalError, type ThemeEditScope } from "./designSystem.js";
import type { ThemeDiagnostic } from "./presentationCss.js";
import type { SiteThemeTokens, ThemeComponent } from "./types.js";

export type ThemeProgress = "generating" | "validating" | "repairing" | "inspecting";
export type ThemeInspection = { state: "passed" | "unavailable" } | { state: "failed"; issues: ThemeDiagnostic[] };

export class ThemeRunError extends Error {
  constructor(readonly code: string, readonly status: number, message: string, readonly issues: ThemeDiagnostic[] = []) {
    super(message);
  }
}

function providerFailure(error: unknown) {
  const { code, message } = error instanceof Error ? error as Error & { code?: string } : { code: "", message: "" };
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

type Repair = NonNullable<Parameters<typeof editTheme>[7]>;
type InspectedCandidate = { tokens: SiteThemeTokens; editedWidgets: ThemeComponent[] };

export async function runThemeProposal(input: {
  provider: AiProvider;
  tokens: SiteThemeTokens;
  prompt: string;
  scope: ThemeEditScope;
  signal: AbortSignal;
  history?: { request: string; reply: string }[];
  image?: AiGenerateInput["image"];
  canGenerate: () => Promise<boolean>;
  record: (result: AiGenerateResult) => Promise<void>;
  progress?: (stage: ThemeProgress, attempt: number) => void;
  inspect?: (candidate: InspectedCandidate) => Promise<ThemeInspection>;
}) {
  const { provider, tokens, prompt, scope, signal } = input;
  const started = performance.now();
  const maxCalls = 3;
  let repair: Repair | undefined;
  let previousSignature = "";
  let usedTokens = 0;
  for (let attempt = 1; attempt <= maxCalls; attempt++) {
    signal.throwIfAborted();
    if (!await input.canGenerate()) throw new ThemeRunError("ai_daily_limit", 429, "This workspace has reached its daily AI allowance.");
    signal.throwIfAborted();
    input.progress?.(attempt === 1 ? "generating" : "repairing", attempt);
    signal.throwIfAborted();
    let generated: Awaited<ReturnType<typeof editTheme>>;
    try {
      generated = await editTheme(provider, tokens, prompt, scope, signal, input.history, input.image, repair);
    } catch (error) {
      await input.record({ text: "", provider: provider.name, model: provider.model,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
      signal.throwIfAborted();
      throw providerFailure(error);
    }
    await input.record(generated.result);
    usedTokens += generated.result.usage.totalTokens;
    signal.throwIfAborted();
    input.progress?.("validating", attempt);
    let diagnostics: ThemeDiagnostic[];
    let preserved: Repair["preserved"];
    try {
      const proposal = generated.proposal();
      let preview: ThemeInspection = { state: "unavailable" };
      if (input.inspect && !proposal.noChange && proposal.editedWidgets.length) {
        input.progress?.("inspecting", attempt);
        preview = await input.inspect(proposal);
        signal.throwIfAborted();
      }
      const { widgetChanges, ...publicProposal } = proposal;
      if (preview.state !== "failed") return { ...publicProposal, verification: {
        requirements: proposal.requirements, preview: preview.state, attempts: attempt, usedTokens, elapsedMs: Math.round(performance.now() - started),
      } };
      diagnostics = preview.issues;
      preserved = Object.fromEntries(Object.entries(widgetChanges).filter(([id]) => !diagnostics.some(issue => issue.widget === id)));
    } catch (error) {
      if (!(error instanceof ThemeProposalError)) throw error;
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
