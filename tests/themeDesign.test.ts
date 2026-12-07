import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestApp, signup } from "./helpers.js";
import type { AiGenerateInput, AiGenerateResult } from "../src/lib/ai/providers/types.js";
import { runThemeProposal } from "../src/lib/themes/designProposal.js";
import { presentationDiagnostics } from "../src/lib/themes/widgetPresentation.js";
import { fallbackTheme } from "../src/lib/themes/designSystem.js";
import { componentTheme } from "../src/lib/themes/types.js";
import { designSystemSchema, type CapturedDesign } from "../src/lib/themes/validation.js";

const evidence: CapturedDesign = {
  version: 2,
  variables: { primary: "#6c4be0" },
  confidence: { typography: .85, primary: .95, surfaces: .85 },
  samples: [
    { role: "page", count: 1, fontFamily: "Arial", fontSize: 16, fontWeight: 400, lineHeight: 1.5,
      letterSpacing: 0, background: "#171b2a", color: "#eef0f8", borderWidth: 0, radius: 0, padding: 8, gap: 0 },
    { role: "display", count: 1, fontFamily: "Georgia", fontSize: 76, fontWeight: 800, lineHeight: 1,
      letterSpacing: 0, borderWidth: 0, radius: 0, padding: 0, gap: 0 },
    { role: "heading", count: 3, fontFamily: "Arial", fontSize: 21, fontWeight: 650, lineHeight: 1.3,
      letterSpacing: 0, borderWidth: 0, radius: 0, padding: 0, gap: 0 },
  ],
};

const output = (text: string): AiGenerateResult => ({
  text, provider: "mock", model: "theme-fixture", usage: { promptTokens: 550, completionTokens: 340, totalTokens: 890 },
});

it("flags a generated layout that cannot become an editable source document", () => {
  const slots = ["heading", "body", "image", "primary", "secondary"].map(slot => `<div data-movcues-content="${slot}"></div>`).join("");
  const html = (tag: string) => `<${tag} class="movcues-widget" data-movcues-widget-type="modal" data-movcues-document-version="1">${slots}</${tag}>`;
  const css = '.movcues-widget::before{content:"";display:block}';
  expect(presentationDiagnostics("modal", { version: 1, html: html("section"), css }, true)).toEqual([]);
  expect(presentationDiagnostics("modal", { version: 1, html: html("span"), css }, true)).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: "invalid_editable_root" })]),
  );
});

describe("theme proposal recovery", () => {
  const modal = (css: string, html?: string) => output(JSON.stringify({ scope: "experience", target: "modal",
    replace_markup: { version: 1, css, html }, explanation: "Updated the modal design." }));
  const valid = modal(".movcues-widget{position:relative;background:#432189}");
  function runFor(responses: AiGenerateResult[], options: Partial<Parameters<typeof runThemeProposal>[0]> = {}) {
    const tokens = fallbackTheme(evidence);
    const generate = vi.fn<(input: AiGenerateInput) => Promise<AiGenerateResult>>();
    responses.forEach(result => generate.mockResolvedValueOnce(result));
    const record = vi.fn(async () => {});
    const queue = runThemeProposal({ provider: { name: "mock", model: "theme-fixture", generate }, tokens,
      prompt: "Use #432189 for the modal surface", scope: "modal", signal: new AbortController().signal,
      canGenerate: async () => true, record, ...options });
    return { queue, generate, record, tokens };
  }

  it("makes one metered call for a valid first pass and checks explicit changed colors", async () => {
    const run = runFor([valid]);
    await expect(run.queue).resolves.toMatchObject({ verification: { attempts: 1, preview: "unavailable",
      usedTokens: 890, requirements: ["Requested color #432189 appears in the change."] } });
    expect(run.record).toHaveBeenCalledTimes(1);
    expect(run.generate.mock.calls[0][0].maxHttpAttempts).toBe(1);
    expect(run.tokens.presentations).toBeUndefined();
  });

  it.each([
    [output('{"scope":'), "invalid_json"],
    [{ ...output(""), finishReason: "length" as const }, "incomplete_output"],
    [modal(".movcues-widget{position:absolute}"), "unsupported_css_property"],
    [modal(".movcues-widget{color:#432189}", '<div class="movcues-widget" data-movcues-widget-type="modal" data-movcues-document-version="1"></div>'), "missing_slot"],
    [output(JSON.stringify({ scope: "foundation", changes: { colors: { primary: "#432189" } }, explanation: "Other area." })), "scope_mismatch"],
    [modal(".movcues-widget{background:#000000}"), "missing_color"],
  ])("repairs %s using %s diagnostics", async (first, code) => {
    const run = runFor([first, valid]);
    await expect(run.queue).resolves.toMatchObject({ verification: { attempts: 2 }, tokens: { presentations: { modal: { css: expect.stringContaining("#432189") } } } });
    expect(JSON.parse(run.generate.mock.calls[1][0].prompt)).toMatchObject({ request: "Use #432189 for the modal surface", scope: "modal",
      repair: { candidate: first.text, diagnostics: expect.arrayContaining([expect.objectContaining({ code })]) } });
    expect(run.record).toHaveBeenCalledTimes(2);
  });

  it("keeps validated siblings while repairing one widget and finalizes atomically", async () => {
    const checklist = { version: 1, css: ".movcues-widget{color:#432189}" };
    const first = output(JSON.stringify({ scope: "widgets", explanation: "Coordinated design.", widgets: {
      modal: { replace_markup: { version: 1, css: ".movcues-widget{position:fixed}" } },
      checklist: { replace_markup: checklist },
    } }));
    const run = runFor([first, valid], { scope: { widgets: ["modal", "checklist"] } });
    await expect(run.queue).resolves.toMatchObject({ tokens: { presentations: { checklist, modal: { css: expect.stringContaining("#432189") } } } });
    expect(JSON.parse(run.generate.mock.calls[1][0].prompt).repair.preserveWidgets).toEqual(["checklist"]);
  });

  it("stops repeated invalid output and never exceeds three changing failures", async () => {
    const repeated = runFor([output("{"), output("{"), valid]);
    await expect(repeated.queue).rejects.toMatchObject({ code: "design_invalid" });
    expect(repeated.generate).toHaveBeenCalledTimes(2);
    const changing = runFor([output("{"), modal(".movcues-widget{position:fixed}"), modal(".movcues-widget{color:#fff}"), valid]);
    await expect(changing.queue).rejects.toMatchObject({ code: "requirements_unmet" });
    expect(changing.generate).toHaveBeenCalledTimes(3);
  });

  it("does not retry an authentication failure or generate after the usage limit", async () => {
    const generate = vi.fn(async () => { throw Object.assign(new Error("provider secret"), { code: "invalid_api_key" }); });
    const unavailable = runFor([], { provider: { name: "openai", model: "fixture", generate } });
    await expect(unavailable.queue).rejects.toMatchObject({ code: "provider_auth", message: "The AI provider rejected its credentials or permissions." });
    expect(generate).toHaveBeenCalledTimes(1);
    const limited = runFor([output("{"), valid], { canGenerate: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false) });
    await expect(limited.queue).rejects.toMatchObject({ code: "ai_daily_limit" });
    expect(limited.generate).toHaveBeenCalledTimes(1);
  });

  it("aborts during a repair and leaves the original draft intact", async () => {
    const controller = new AbortController();
    const progress = vi.fn((stage: string) => { if (stage === "repairing") controller.abort(); });
    const run = runFor([output("{"), valid], { signal: controller.signal, progress });
    await expect(run.queue).rejects.toMatchObject({ name: "AbortError" });
    expect(run.tokens.presentations).toBeUndefined();
  });

  it("uses actual browser feedback for a targeted repair when a preview inspector reports overflow", async () => {
    const inspect = vi.fn().mockResolvedValueOnce({ state: "failed", issues: [{ stage: "preview", code: "preview_overflow", widget: "modal", message: "The modal overflows." }] })
      .mockResolvedValueOnce({ state: "passed" });
    const run = runFor([modal(".movcues-widget{width:850px;background:#432189}"), valid], { inspect });
    await expect(run.queue).resolves.toMatchObject({ verification: { attempts: 2, preview: "passed" } });
    expect(JSON.parse(run.generate.mock.calls[1][0].prompt).repair.diagnostics[0].code).toBe("preview_overflow");
  });
});

describe("Geo Theme Studio", () => {
  const generate = vi.fn<(input: AiGenerateInput) => Promise<AiGenerateResult>>();
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let root: string;
  let siteId: string;
  let headers: { authorization: string };

  beforeEach(async () => {
    generate.mockReset();
    ctx = await createTestApp({ aiProvider: { name: "mock", model: "theme-fixture", generate } });
    const account = await signup(ctx.app);
    headers = { authorization: `Bearer ${account.accessToken}` };
    const site = (await ctx.app.inject({ method: "POST", url: `/orgs/${account.org.id}/sites`, headers, payload: {
      name: "Studio", domain: "https://studio.example.test",
    } })).json();
    root = `/orgs/${account.org.id}/sites/${site.id}`;
    siteId = site.siteId;
  });
  afterEach(async () => { await ctx.app.close(); ctx.cleanup(); });

  async function captureDesign() {
    const capture = (await ctx.app.inject({ method: "POST", url: `${root}/theme-captures`, headers, payload: { explicit: true } })).json().capture;
    const configUrl = `/public/config/${siteId}`;
    expect((await ctx.app.inject({ method: "GET", url: configUrl })).json().themeCapture).toBeUndefined();
    expect((await ctx.app.inject({ method: "GET", url: `${configUrl}?themeCapture=${capture.id}` })).json().themeCapture.id).toBe(capture.id);
    const received = await ctx.app.inject({ method: "POST", url: `/public/sites/${siteId}/theme-captures/${capture.id}`,
      headers: { origin: "https://studio.example.test" }, payload: { evidence } });
    expect(received.statusCode, received.body).toBe(201);
    return { id: capture.id as string, url: `${root}/theme-captures/${capture.id}/design` };
  }

  it("generates once per capture, clamps display sizes and keeps the proposal out of active experiences", async () => {
    const { id, url } = await captureDesign();
    let finish!: (result: AiGenerateResult) => void;
    generate.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const request = ctx.app.inject({ method: "POST", url, headers }).then(response => response);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    expect((await ctx.app.inject({ method: "POST", url, headers })).json().status).toBe("working");
    const invalidScale = fallbackTheme(evidence);
    invalidScale.components!.guide!.headingFontSize = 60;
    invalidScale.colors.primaryForeground = "#6c4be0";
    invalidScale.typography.headingFontFamily = "Unobserved Fancy Face";
    finish(output(JSON.stringify({ tokens: invalidScale, explanation: "Matched the product’s dark surfaces.", assumptions: ["Used Arial from application headings."] })));
    const generated = (await request).json();
    expect(generated).toMatchObject({ status: "ready", proposal: { tokens: { version: 2, typography: { headingFontFamily: "Arial" },
      colors: { primary: "#6c4be0", primaryForeground: "#ffffff" }, components: { guide: { headingFontSize: 18 } } } } });
    expect(generate.mock.calls[0][0].prompt).not.toContain("Georgia");
    expect((await ctx.app.inject({ method: "POST", url, headers })).json()).toEqual(generated);
    expect(generate).toHaveBeenCalledTimes(1);
    expect((await ctx.app.inject({ method: "GET", url: `${root}/theme`, headers })).json().active).toBeNull();

    const saved = await ctx.app.inject({ method: "POST", url: `${root}/style-presets`, headers, payload: {
      name: "Studio dark", sourceCaptureId: id, tokens: generated.proposal.tokens,
    } });
    expect(saved.statusCode, saved.body).toBe(201);
    const style = saved.json().preset;
    expect(style.sourceCaptureId).toBe(id);
    expect(style.sourceDesign).toEqual(generated.proposal);
    const stale = await ctx.app.inject({ method: "PATCH", url: `${root}/style-presets/${style.id}`, headers, payload: { name: "Stale edit", expectedUpdatedAt: "2020-01-01T00:00:00Z" } });
    expect(stale.json()).toEqual({ error: "style_preset_conflict" });
    const reimport = await captureDesign();
    expect(reimport.id).not.toBe(id);
    expect((await ctx.app.inject({ method: "GET", url, headers })).json()).toEqual(generated);
  });

  it("labels malformed or failed responses as fallback and allows an explicit retry", async () => {
    const capture = await captureDesign();
    generate.mockResolvedValueOnce(output('{ "tokens": { "arbitraryCss": "script()" } }'));
    generate.mockRejectedValueOnce(new Error("network unavailable"));
    const malformed = (await ctx.app.inject({ method: "POST", url: capture.url, headers })).json();
    expect(malformed).toMatchObject({ status: "failed", reason: "invalid_design", fallback: {
      version: 2, colors: { background: "#171b2a" }, typography: { headingFontFamily: "Arial" },
    } });
    expect((await ctx.app.inject({ method: "POST", url: capture.url, headers })).json()).toEqual(malformed);
    const savedFallback = (await ctx.app.inject({ method: "POST", url: `${root}/style-presets`, headers, payload: {
      name: "Fallback design", sourceCaptureId: capture.id, sourceFallback: true, tokens: malformed.fallback,
    } })).json().preset;
    expect(savedFallback.sourceDesign.tokens).toEqual(malformed.fallback);
    expect((await ctx.app.inject({ method: "POST", url: capture.url, headers, payload: { retry: true } })).json().reason).toBe("provider_error");
    expect(generate).toHaveBeenCalledTimes(2);
    const stranger = await signup(ctx.app);
    expect((await ctx.app.inject({ method: "GET", url: capture.url, headers: { authorization: `Bearer ${stranger.accessToken}` } })).statusCode).toBe(404);
  });

  it("turns a provider timeout into an explicit fallback", async () => {
    const { url } = await captureDesign();
    const originalTimeout = AbortSignal.timeout;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(milliseconds => milliseconds === 42_000
      ? AbortSignal.abort(new DOMException("Fixture elapsed", "TimeoutError"))
      : originalTimeout.call(AbortSignal, milliseconds));
    generate.mockImplementation(async input => {
      input.signal?.throwIfAborted();
      return output("{}");
    });
    try {
      const result = (await ctx.app.inject({ method: "POST", url, headers })).json();
      expect(result).toMatchObject({ status: "failed", reason: "timeout", fallback: { version: 2 } });
    } finally { timeout.mockRestore(); }
  });

  it("validates assistant scope and leaves unrelated theme fields untouched", async () => {
    const tokens = fallbackTheme(evidence);
    const url = `${root}/theme-proposals`;
    generate.mockResolvedValueOnce(output(JSON.stringify({ scope: "experience", target: "survey", changes: { headingFontSize: 24 }, explanation: "Raised the survey heading." })));
    const payload = { tokens, request: "Only update the survey heading", scope: "survey", revision: 3 };
    const result = await ctx.app.inject({ method: "POST", url, headers, payload });
    expect(result.statusCode, result.body).toBe(200);
    const { tokens: edited, revision } = result.json();
    expect(revision).toBe(3);
    expect(edited.components.survey.headingFontSize).toBe(24);
    expect(edited.components.modal).toEqual(JSON.parse(JSON.stringify(tokens.components?.modal)));
    expect(edited.colors).toEqual(tokens.colors);
    generate.mockResolvedValueOnce(output(JSON.stringify({ scope: "foundation", changes: { colors: { primary: "#333333" } }, explanation: "Changed all buttons." })));
    expect((await ctx.app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(502);
    expect((await ctx.app.inject({ method: "GET", url: `${root}/style-presets`, headers })).json()).toEqual({ presets: [] });
  });

  it("validates and applies a combined scoped redesign atomically", async () => {
    const tokens = fallbackTheme(evidence);
    const url = `${root}/theme-proposals`;
    const html = '<section class="movcues-widget" data-movcues-widget-type="modal" data-movcues-document-version="1">'
      + ["heading", "body", "image", "primary", "secondary"].map(slot => `<div data-movcues-content="${slot}"></div>`).join("") + "</section>";
    const modal = { version: 1, html, css: ".movcues-widget{display:grid;gap:16px;background:linear-gradient(45deg,#123456,#abcabc)} @media (max-width: 420px){.movcues-widget{gap:8px}}" };
    const checklist = { version: 1, css: ".movcues-widget .movcues-checklist__item{border-radius:12px}" };
    const proposal = { scope: "widgets", widgets: {
      modal: { replace_markup: modal, changes: { width: 640 } }, checklist: { replace_markup: checklist },
    }, explanation: "Coordinated layout and task cards." };
    generate.mockResolvedValueOnce(output(JSON.stringify(proposal)));
    const payload = { tokens, revision: 4, request: "Use a bento layout", scope: { widgets: ["modal", "checklist"] } };
    const response = await ctx.app.inject({ method: "POST", url, headers, payload });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ revision: 4, tokens: {
      colors: tokens.colors, presentations: { modal, checklist }, components: { modal: { width: 640 } },
    } });
    const result = response.json().tokens;
    expect(componentTheme(result, "modal").presentations).toEqual({ modal });
    const saved = await ctx.app.inject({ method: "POST", url: `${root}/style-presets`, headers, payload: { name: "Bento", tokens: result } });
    expect(saved.statusCode, saved.body).toBe(201);
    generate.mockResolvedValueOnce(output(JSON.stringify({ ...proposal, widgets: {
      ...proposal.widgets, checklist: { replace_markup: { ...checklist, css: "body{color:red}" } },
    } })));
    expect((await ctx.app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(502);
    generate.mockResolvedValueOnce(output(JSON.stringify(proposal)));
    expect((await ctx.app.inject({ method: "POST", url, headers, payload: { ...payload, scope: "modal" } })).statusCode).toBe(502);
    expect((await ctx.app.inject({ method: "GET", url: `${root}/style-presets`, headers })).json().presets).toHaveLength(1);
  });

  it("enforces element scope and forwards only the selected widget source and image", async () => {
    const tokens = fallbackTheme(evidence);
    tokens.presentations = { banner: { version: 1, css: ".movcues-widget{color:rebeccapurple}" } };
    const image = { mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" };
    const payload = { tokens, image, request: "Use this orange for the heading", revision: 8, scope: { widget: "modal", element: "heading" } };
    const url = `${root}/theme-proposals`;
    generate.mockResolvedValueOnce(output(JSON.stringify({ scope: "element", declarations: "color:#ff8822", explanation: "Changed the heading." })));
    const response = await ctx.app.inject({ method: "POST", url, headers, payload });
    expect(response.statusCode, response.body).toBe(200);
    expect(generate.mock.calls[0][0].image).toEqual(image);
    expect(generate.mock.calls[0][0].prompt).not.toContain("rebeccapurple");
    expect(response.json().tokens.presentations.modal.css).toContain('[data-movcues-content="heading"]{color:#ff8822}');
    generate.mockResolvedValueOnce(output(JSON.stringify({ scope: "element", declarations: "color:orange} .movcues-widget{background:red", explanation: "Invalid scope." })));
    expect((await ctx.app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(502);
    expect((await ctx.app.inject({ method: "POST", url, headers, payload: { ...payload, image: { ...image, mimeType: "image/jpeg" } } })).statusCode).toBe(400);
  });

  it.each([
    'body .movcues-widget{color:red}',
    '.movcues-widget{background:url(https://external.example/red)}',
    '.movcues-widget{position:fixed}',
    '.movcues-widget button{display:none}',
    '.movcues-widget button{font-size:0px}',
    '@keyframes smile{.movcues-widget{color:red}}',
  ])("rejects unsafe persisted theme CSS %s", css => {
    expect(designSystemSchema.safeParse({ ...fallbackTheme(evidence), presentations: { modal: { version: 1, css } } }).success).toBe(false);
  });

  it("resolves inherited controls before component overrides and retains legacy input", () => {
    const theme = fallbackTheme(evidence);
    theme.shared = { primaryButton: { radius: 10, minHeight: 38 }, secondaryButton: { radius: 8 } };
    theme.components!.modal!.buttonRadius = 14;
    const modal = componentTheme(theme, "modal");
    expect(modal.shared).toEqual({ primaryButton: { radius: 14, minHeight: 38 }, secondaryButton: { radius: 14 } });
    expect(modal.typography.headingFontSize).toBe(25);
    expect(theme.shared.primaryButton?.radius).toBe(10);
  });
});
