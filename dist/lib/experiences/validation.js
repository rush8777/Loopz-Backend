import { widgetStyleSchema, widgetStyleDiagnostics } from "../themes/widgetPresentation.js";
import { geoAgentConfig } from "../geoAgent/config.js";
import { isPendingGuideCapture } from "./guideCaptureContract.js";
import { surveyBranchErrors } from "./surveyLogic.js";
import { z } from "zod";
import { builderCssIsSafe, builderHtmlIsSafe } from "./builderContentContract.js";
import { pageRuleSchema } from "../pages/validation.js";
import { siteThemeTokensSchema } from "../themes/validation.js";
import { rawOnsiteDocument, validateCompiledOnsiteBuilder } from "./onsiteDocument.js";
import { resolveTemplate, SAVED_LAYOUT_ID } from "./templateRegistry.js";
const selectorSchema = z.string().trim().min(1).max(1000);
const safeColorSchema = z.string().trim().min(1).max(40).regex(/^(#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([0-9.,%\s-]+\)|[a-z]{1,20})$/i, "unsupported color value");
const actionSchema = z.object({
    label: z.string().trim().min(1).max(80),
    type: z.enum(["dismiss", "next_step", "previous_step", "open_url", "track_event"]),
    url: z.url().max(2000).optional(),
    eventName: z.string().trim().min(1).max(200).optional(),
}).superRefine((action, ctx) => {
    if (action.type === "open_url" && !action.url)
        ctx.addIssue({ code: "custom", path: ["url"], message: "url is required" });
    if (action.url && !/^https?:\/\//i.test(action.url))
        ctx.addIssue({ code: "custom", path: ["url"], message: "only http(s) URLs are allowed" });
    if (action.type === "track_event" && !action.eventName)
        ctx.addIssue({ code: "custom", path: ["eventName"], message: "eventName is required" });
});
export const contentSchema = z.object({
    heading: z.string().trim().max(160),
    body: z.string().trim().max(2000),
    primaryAction: actionSchema.optional(),
    secondaryAction: z.object({ label: z.string().trim().min(1).max(80), type: z.literal("dismiss") }).optional(),
});
export const targetSchema = z.object({
    primarySelector: selectorSchema,
    fallbackSelectors: z.array(selectorSchema).max(5),
    label: z.string().max(200).optional(),
    role: z.string().max(80).optional(),
    tagName: z.string().max(40).optional(),
    reliability: z.enum(["reliable", "moderate", "fragile"]),
    targetContext: z.object({ pagePath: z.string().min(1).max(2048), match: z.literal("path").optional() }).strict().optional(),
});
const sizeSchema = z.object({
    width: z.discriminatedUnion("mode", [z.object({ mode: z.literal("auto") }).strict(), z.object({ mode: z.literal("fixed"), value: z.number().int().min(1).max(4000) }).strict(), z.object({ mode: z.literal("full") }).strict()]),
    height: z.discriminatedUnion("mode", [z.object({ mode: z.literal("auto") }).strict(), z.object({ mode: z.literal("fixed"), value: z.number().int().min(1).max(4000) }).strict(), z.object({ mode: z.literal("viewport") }).strict()]),
}).strict();
const designSchema = z.object({
    width: z.enum(["sm", "md", "lg"]),
    size: sizeSchema.optional(),
    theme: z.object({
        background: safeColorSchema,
        foreground: safeColorSchema,
        primary: safeColorSchema,
        borderRadius: z.enum(["sm", "md", "lg"]),
        spacing: z.number().min(0).max(64).optional(),
        siteTheme: siteThemeTokensSchema.optional(),
    }),
});
const templateIdentitySchema = z.object({ id: z.string().trim().min(1).max(100).regex(/^[a-z0-9-]+$/), version: z.literal(1) }).strict();
const visualThemeSchema = z.object({
    source: z.enum(["template", "site", "preset"]),
    preset: z.enum(["minimal", "modern", "soft", "dark"]).optional(),
    savedStyleId: z.string().min(1).max(100).optional(),
    templateId: z.string().trim().min(1).max(100).regex(/^[a-z0-9-]+$/).optional(),
    templateTokens: siteThemeTokensSchema,
    baseTokens: siteThemeTokensSchema,
    overrides: z.object({
        primary: safeColorSchema.optional(), secondary: safeColorSchema.optional(), background: safeColorSchema.optional(), text: safeColorSchema.optional(),
        bodyFontFamily: z.string().trim().min(1).max(200).refine(value => !/[{};@]|url\s*\(/i.test(value), "unsafe font family").optional(),
        headingFontFamily: z.string().trim().min(1).max(200).refine(value => !/[{};@]|url\s*\(/i.test(value), "unsafe font family").optional(),
        bodyFontSize: z.number().min(8).max(72).optional(), headingFontSize: z.number().min(10).max(160).optional(),
        buttonRadius: z.number().min(0).max(100).optional(), radius: z.number().min(0).max(100).optional(),
        shadow: z.object({ x: z.number().min(-100).max(100), y: z.number().min(-100).max(100), blur: z.number().min(0).max(200), spread: z.number().min(-100).max(100), color: safeColorSchema }).strict().optional(),
        spacing: z.number().min(0).max(64).optional(),
    }).strict(),
}).strict();
function builderProjectValueIsSafe(value) {
    if (typeof value === "string")
        return !/<\s*script\b|\son[a-z]+\s*=|javascript\s*:/i.test(value);
    if (Array.isArray(value))
        return value.every(builderProjectValueIsSafe);
    if (!value || typeof value !== "object")
        return true;
    return Object.entries(value).every(([key, nested]) => (key === "onsiteDocument" || !/^on[a-z]+$/i.test(key)) && !/^script(?:-|$)/i.test(key) && builderProjectValueIsSafe(nested));
}
const builderShape = {
    version: z.literal(1),
    projectData: z.record(z.string(), z.unknown()).refine(builderProjectValueIsSafe, "unsafe builder project data").superRefine((data, context) => {
        if (data.widgetPresentation === undefined)
            return;
        const style = widgetStyleSchema.safeParse(data.widgetPresentation);
        if (!style.success)
            context.addIssue({ code: "custom", path: ["widgetPresentation"], message: "Invalid widget presentation." });
        else
            for (const issue of widgetStyleDiagnostics(style.data.css)) {
                context.addIssue({ code: "custom", path: ["widgetPresentation", "css"], message: issue.message });
            }
    }),
    css: z.string().max(250_000).refine(builderCssIsSafe, "builder CSS must be safe and scoped under .movcues-widget"),
    canvas: z.object({ zoom: z.number().finite().min(25).max(200), panX: z.number().finite(), panY: z.number().finite() }).strict().optional(),
};
const builderSchema = z.object({ ...builderShape, html: z.string().max(500_000).refine(value => builderHtmlIsSafe(value), "unsafe builder HTML") }).strict();
const surveyBuilderSchema = z.object({ ...builderShape, html: z.string().max(500_000).refine(value => builderHtmlIsSafe(value, true), "unsafe survey builder HTML") }).strict();
const layerSchema = z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("auto") }).strict(),
    z.object({ mode: z.literal("relative"), relation: z.enum(["above", "below"]), target: targetSchema }).strict(),
    z.object({ mode: z.literal("always_on_top") }).strict(),
    z.object({ mode: z.literal("custom"), zIndex: z.number().int().min(1).max(2147483647) }).strict(),
]);
const behaviorSchema = z.object({
    dismissible: z.boolean(),
    showCloseButton: z.boolean().optional(),
    layer: layerSchema.optional(),
    zIndex: z.number().int().min(1).max(2147483647).optional(),
    placement: z.enum(["auto", "top", "right", "bottom", "left"]).optional(),
    alignment: z.enum(["start", "center", "end"]).optional(),
    offset: z.number().int().min(0).max(100).optional(),
    pointer: z.object({ enabled: z.boolean().optional(), size: z.number().int().min(4).max(30).optional() }).strict().optional(),
    toastPosition: z.enum(["top-left", "top-right", "bottom-left", "bottom-right"]).optional(),
    autoDismissMs: z.number().int().min(500).max(300000).nullable().optional(),
    cursorOffset: z.object({ x: z.number().int().min(-200).max(200), y: z.number().int().min(-200).max(200) }).optional(),
    modalLayout: z.enum(["center", "fullscreen"]).optional(),
    backdrop: z.boolean().optional(),
    backdropOpacity: z.number().min(0).max(0.9).optional(),
    closeOnBackdrop: z.boolean().optional(),
    slideoutPosition: z.enum(["top-left", "top-right", "bottom-left", "bottom-right", "center-left", "center-right"]).optional(),
    bannerPosition: z.enum(["top", "bottom"]).optional(),
    bannerDisplayMode: z.enum(["inline", "overlay"]).optional(),
    hotspotStyle: z.enum(["pulse", "dot", "question"]).optional(),
    hotspotColor: safeColorSchema.optional(),
});
const targetingSchema = z.object({
    pageRules: z.array(pageRuleSchema).max(30),
    audience: z.discriminatedUnion("type", [
        z.object({ type: z.literal("all") }),
        z.object({ type: z.literal("segment"), segmentId: z.string().min(1).max(64) }),
        z.object({ type: z.literal("segment_rules"), logic: z.enum(["all", "any"]), conditions: z.array(z.object({ id: z.string().min(1).max(64), segmentId: z.string().min(1).max(64), operator: z.enum(["matches", "not_matches"]) })).min(1).max(20) }),
    ]),
    trigger: z.discriminatedUnion("type", [
        z.object({ type: z.literal("page_load") }),
        z.object({ type: z.literal("custom_event"), eventName: z.string().trim().min(1).max(200) }),
        z.object({ type: z.literal("manual") }),
    ]),
    frequency: z.object({
        mode: z.enum(["once", "once_per_session", "every_time"]),
        cooldownHours: z.number().int().min(1).max(8760).optional(),
        maxImpressions: z.number().int().min(1).max(10000).optional(),
    }),
    priority: z.number().int().min(-1000).max(1000),
    interruptPolicy: z.enum(["queue", "interrupt"]).optional(),
    schedule: z.object({ startsAt: z.iso.datetime().optional(), endsAt: z.iso.datetime().optional() }).optional().superRefine((value, ctx) => { if (value?.startsAt && value.endsAt && value.startsAt >= value.endsAt)
        ctx.addIssue({ code: "custom", message: "end must be after start" }); }),
    allowedOrigins: z.array(z.url().transform(value => new URL(value).origin)).max(20).optional(),
});
export const geoAgentDefinitionSchema = z.object({
    geoAgent: geoAgentConfig,
    guidanceCursor: z.object({
        design: designSchema,
        builder: builderSchema.optional(),
        cursorOffset: behaviorSchema.shape.cursorOffset,
    }).strict().optional(),
    targeting: targetingSchema,
}).strict().superRefine(({ geoAgent, targeting }, ctx) => {
    if (targeting.trigger.type !== "page_load" || targeting.frequency.mode !== "every_time" || targeting.frequency.maxImpressions || targeting.frequency.cooldownHours) {
        ctx.addIssue({ code: "custom", path: ["targeting"], message: "Geo Agent is a persistent page-load widget" });
    }
});
export const widgetDefinitionSchema = z.object({
    content: contentSchema,
    design: designSchema,
    behavior: behaviorSchema,
    builder: builderSchema.optional(),
    target: targetSchema.optional(),
    targeting: targetingSchema,
    survey: z.lazy(() => surveyConfigSchema).optional(),
    visualTheme: visualThemeSchema.optional(),
    template: templateIdentitySchema.optional(),
}).strict().superRefine((definition, ctx) => {
    if (definition.content.primaryAction?.type === "next_step" || definition.content.primaryAction?.type === "previous_step")
        ctx.addIssue({ code: "custom", path: ["content", "primaryAction", "type"], message: "step navigation is only supported by guides" });
});
const surveyIdSchema = z.string().trim().min(1).max(64);
const surveyOptionSchema = z.object({ id: surveyIdSchema, label: z.string().trim().min(1).max(200) }).strict();
const surveyQuestionBase = { id: surveyIdSchema, label: z.string().trim().min(1).max(500), required: z.boolean().optional() };
export const surveyQuestionSchema = z.discriminatedUnion("type", [
    z.object({ ...surveyQuestionBase, type: z.literal("single_choice"), options: z.array(surveyOptionSchema).min(1).max(20) }).strict(),
    z.object({ ...surveyQuestionBase, type: z.literal("multiple_choice"), options: z.array(surveyOptionSchema).min(1).max(20) }).strict(),
    z.object({ ...surveyQuestionBase, type: z.literal("short_text"), placeholder: z.string().max(500).optional(), maxLength: z.number().int().min(1).max(10_000).optional() }).strict(),
    z.object({ ...surveyQuestionBase, type: z.literal("long_text"), placeholder: z.string().max(500).optional(), maxLength: z.number().int().min(1).max(10_000).optional() }).strict(),
    z.object({ ...surveyQuestionBase, type: z.literal("rating"), min: z.number().int().min(0).max(100), max: z.number().int().min(1).max(100) }).strict().refine(value => value.max > value.min && value.max - value.min <= 20, { message: "rating range must be ascending and contain at most 21 values" }),
    z.object({ ...surveyQuestionBase, type: z.literal("nps") }).strict(),
]);
const surveyBranchingSchema = z.object({
    rules: z.array(z.object({ questionId: surveyIdSchema, operator: z.enum(["equals", "not_equals", "includes", "gte", "lte", "answered"]), value: z.union([z.string().max(10000), z.number().int()]).optional(), nextStepId: surveyIdSchema }).strict()).max(10),
    defaultNextStepId: surveyIdSchema.optional(),
}).strict();
const surveyStepSchema = z.object({
    branching: surveyBranchingSchema.optional(),
    id: surveyIdSchema,
    content: z.object({ heading: z.string().trim().max(500), body: z.string().trim().max(2000) }).strict(),
    questions: z.array(surveyQuestionSchema).max(20),
    builder: surveyBuilderSchema.optional(),
    size: sizeSchema.optional(),
    behavior: z.object({ layer: layerSchema.optional() }).strict().optional(),
}).strict().superRefine((step, ctx) => {
    const questionIds = new Set();
    step.questions.forEach((question, questionIndex) => {
        if (questionIds.has(question.id))
            ctx.addIssue({ code: "custom", path: ["questions", questionIndex, "id"], message: "question IDs must be unique" });
        questionIds.add(question.id);
        if ("options" in question) {
            const optionIds = new Set();
            question.options.forEach((option, optionIndex) => { if (optionIds.has(option.id))
                ctx.addIssue({ code: "custom", path: ["questions", questionIndex, "options", optionIndex, "id"], message: "option IDs must be unique" }); optionIds.add(option.id); });
        }
    });
    if (step.builder) {
        const markers = Array.from(step.builder.html.matchAll(/<[^>]*\bdata-movcues-question-id\s*=\s*["']([^"']+)["'][^>]*>/gi));
        const structured = new Map(step.questions.map(question => [question.id, question.type]));
        const counts = new Map();
        markers.forEach(marker => {
            const id = marker[1];
            counts.set(id, (counts.get(id) ?? 0) + 1);
            const type = /\bdata-movcues-question-type\s*=\s*["']([^"']+)["']/i.exec(marker[0])?.[1];
            if (!structured.has(id) || structured.get(id) !== type)
                ctx.addIssue({ code: "custom", path: ["builder", "html"], message: "survey question markup must match structured question IDs and types" });
        });
        step.questions.forEach(question => { if (counts.get(question.id) !== 1)
            ctx.addIssue({ code: "custom", path: ["builder", "html"], message: `question ${question.id} must appear exactly once in builder HTML` }); });
    }
});
export const surveyConfigSchema = z.object({
    presentation: z.literal("structured").optional(),
    instructions: z.string().trim().max(2000).optional(),
    steps: z.array(surveyStepSchema).min(1).max(20),
    showProgress: z.boolean(),
    allowBack: z.boolean(),
    submitLabel: z.string().trim().min(1).max(80),
}).strict().superRefine((survey, ctx) => {
    surveyBranchErrors(survey).forEach(message => ctx.addIssue({ code: "custom", path: ["steps"], message }));
    const stepIds = new Set();
    const questionIds = new Set();
    survey.steps.forEach((step, stepIndex) => {
        if (survey.presentation === "structured" && step.id === "submit")
            ctx.addIssue({ code: "custom", path: ["steps", stepIndex, "id"], message: "Submit is reserved for survey completion" });
        if (stepIds.has(step.id))
            ctx.addIssue({ code: "custom", path: ["steps", stepIndex, "id"], message: "step IDs must be unique" });
        stepIds.add(step.id);
        step.questions.forEach((question, questionIndex) => { if (questionIds.has(question.id))
            ctx.addIssue({ code: "custom", path: ["steps", stepIndex, "questions", questionIndex, "id"], message: "question IDs must be unique across the survey" }); questionIds.add(question.id); });
        if (survey.presentation === "structured" && (step.builder || step.size || step.behavior))
            ctx.addIssue({ code: "custom", path: ["steps", stepIndex], message: "Structured survey steps inherit the survey design" });
        if (step.builder && rawOnsiteDocument(step.builder) !== undefined)
            validateCompiledOnsiteBuilder(step.builder, step.content, "survey", false, { questions: step.questions, submitLabel: survey.submitLabel }).forEach(message => ctx.addIssue({ code: "custom", path: ["steps", stepIndex, "builder"], message }));
    });
});
const guideStepFields = {
    id: z.string().min(1).max(64),
    label: z.string().trim().min(1).max(80).optional(),
    pattern: z.enum(["anchored_card", "modal"]).optional(),
    content: contentSchema,
    builder: builderSchema.optional(),
    size: sizeSchema.optional(),
    advance: z.discriminatedUnion("type", [
        z.object({ type: z.literal("button") }).strict(),
        z.object({ type: z.literal("element_click"), target: targetSchema.optional() }).strict(),
        z.object({ type: z.literal("element_hover"), target: targetSchema.optional(), durationMs: z.number().int().min(100).max(60_000).optional() }).strict(),
        z.object({ type: z.literal("custom_event"), eventName: z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/, "event names cannot contain control characters") }).strict(),
        z.object({ type: z.literal("route"), pageRules: z.array(pageRuleSchema).min(1).max(30).refine(rules => rules.some(rule => rule.kind === "include"), "at least one include rule is required").refine(rules => rules.every(rule => Boolean(rule.value.trim())), "page rules cannot be blank") }).strict(),
    ]).optional(),
    presentation: z.object({ delayMs: z.number().int().min(0).max(30_000).optional(), missingTarget: z.object({ action: z.enum(["wait", "skip", "dismiss"]), timeoutMs: z.number().int().min(100).max(60_000) }).strict().optional() }).strict().optional(),
    target: targetSchema.optional(),
    behavior: behaviorSchema.pick({ placement: true, alignment: true, offset: true, pointer: true, dismissible: true, layer: true, backdrop: true, backdropOpacity: true, closeOnBackdrop: true }),
};
const guideStepSchema = z.object(guideStepFields).superRefine((step, ctx) => {
    if (step.pattern === "modal" && (step.advance?.type === "element_click" || step.advance?.type === "element_hover"))
        ctx.addIssue({ code: "custom", path: ["advance"], message: "modal guide steps cannot advance from a DOM target" });
    if (step.pattern === "modal" && step.presentation?.missingTarget)
        ctx.addIssue({ code: "custom", path: ["presentation", "missingTarget"], message: "missing-target behavior applies only to Anchored Card steps" });
    if (step.builder && rawOnsiteDocument(step.builder) !== undefined)
        validateCompiledOnsiteBuilder(step.builder, step.content, step.pattern ?? "anchored_card", true).filter(message => !message.includes("does not match")).forEach(message => ctx.addIssue({ code: "custom", path: ["builder"], message }));
    else {
        if (!step.content.heading.trim())
            ctx.addIssue({ code: "custom", path: ["content", "heading"], message: "heading is required for legacy content" });
        if (!step.content.body.trim())
            ctx.addIssue({ code: "custom", path: ["content", "body"], message: "body is required for legacy content" });
    }
});
export const guideDefinitionSchema = z.object({
    steps: z.array(guideStepSchema).min(1).max(20),
    design: designSchema,
    behavior: z.object({ layer: layerSchema.optional() }).strict().optional(),
    targeting: targetingSchema,
    visualTheme: visualThemeSchema.optional(),
    template: templateIdentitySchema.optional(),
}).strict().superRefine((guide, ctx) => { const ids = new Set(); guide.steps.forEach((step, index) => { if (ids.has(step.id))
    ctx.addIssue({ code: "custom", path: ["steps", index, "id"], message: "Guide step IDs must be unique" }); ids.add(step.id); }); });
export function guidePublishIssues(guide) {
    const issues = [];
    if (isPendingGuideCapture(guide))
        issues.push({ path: ["steps"], message: "Finish Guided Capture before publishing this guide." });
    guide.steps.forEach((step, index) => {
        const label = `Step ${index + 1}${step.label ? ` (${step.label})` : ""}`;
        if (step.pattern !== "modal" && !step.target)
            issues.push({ path: ["steps", index, "target"], message: `${label}: select a positioning target.` });
        if ((step.advance?.type === "element_click" || step.advance?.type === "element_hover") && !(step.advance.target ?? step.target))
            issues.push({ path: ["steps", index, "advance", "target"], message: `${label}: select the website element that advances this step.` });
        if (step.presentation?.missingTarget?.action === "skip" && index === guide.steps.length - 1)
            issues.push({ path: ["steps", index, "presentation", "missingTarget"], message: `${label}: add a following step before choosing Skip, or choose Wait/Dismiss.` });
    });
    return issues;
}
const checklistTargetingSchema = targetingSchema.pick({ pageRules: true, audience: true, priority: true, schedule: true, allowedOrigins: true });
const checklistIdSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "IDs may contain only letters, numbers, underscores, and hyphens");
const checklistActionSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("launch_guide"), experienceId: checklistIdSchema }).strict(),
    z.object({ type: z.literal("navigate"), url: z.string().trim().min(1).max(2000).refine(value => value.startsWith("/") || /^https?:\/\//i.test(value), "navigate URL must be relative or http(s)") }).strict(),
    z.object({ type: z.literal("open_url"), url: z.url().max(2000).refine(value => /^https?:\/\//i.test(value), "only http(s) URLs are allowed") }).strict(),
    z.object({ type: z.literal("none") }).strict(),
]);
const checklistCompletionSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("segment"), segmentId: checklistIdSchema }).strict(),
    z.object({ type: z.literal("guide_completed"), experienceId: checklistIdSchema }).strict(),
    z.object({ type: z.literal("item_clicked") }).strict(),
]);
export const checklistDefinitionSchema = z.object({
    title: z.string().trim().min(1).max(160),
    description: z.string().trim().max(2000).optional(),
    items: z.array(z.object({ id: checklistIdSchema, title: z.string().trim().min(1).max(200), description: z.string().trim().max(1000).optional(), action: checklistActionSchema, completion: checklistCompletionSchema }).strict()).min(1).max(20),
    behavior: z.object({ position: z.enum(["bottom-left", "bottom-right"]), order: z.enum(["any", "sequential"]), dismissible: z.boolean(), initialState: z.enum(["expanded", "collapsed"]), showRemainingCount: z.boolean() }).strict(),
    completionMessage: z.object({ title: z.string().trim().min(1).max(160), description: z.string().trim().max(2000).optional(), acknowledgeLabel: z.string().trim().min(1).max(80) }).strict(),
    targeting: checklistTargetingSchema,
    builder: builderSchema,
    design: designSchema.optional(),
    visualTheme: visualThemeSchema.optional(),
    template: templateIdentitySchema.optional(),
}).strict().superRefine((definition, ctx) => {
    if (rawOnsiteDocument(definition.builder) !== undefined)
        validateCompiledOnsiteBuilder(definition.builder, { heading: definition.title, body: definition.description ?? "" }, "checklist", false, undefined, definition).forEach(message => ctx.addIssue({ code: "custom", path: ["builder"], message }));
    const ids = new Set();
    definition.items.forEach((item, index) => { if (ids.has(item.id))
        ctx.addIssue({ code: "custom", path: ["items", index, "id"], message: "Checklist item IDs must be unique" }); ids.add(item.id); if (item.action.type === "none" && item.completion.type !== "item_clicked")
        ctx.addIssue({ code: "custom", path: ["items", index, "action"], message: "Items without an action must complete when clicked" }); });
    const rootCount = Array.from(definition.builder.html.matchAll(/data-movcues-checklist-role\s*=\s*["']root["']/gi)).length;
    if (rootCount !== 1)
        ctx.addIssue({ code: "custom", path: ["builder", "html"], message: "Checklist builder must contain exactly one root marker" });
    for (const role of ["title", "items", "progress", "launcher-label", "remaining-count", "completion-title", "completion-description", "completion-acknowledge"]) {
        if (!new RegExp(`data-movcues-checklist-role\\s*=\\s*["']${role}["']`, "i").test(definition.builder.html))
            ctx.addIssue({ code: "custom", path: ["builder", "html"], message: `Checklist builder is missing ${role}` });
    }
    const markers = Array.from(definition.builder.html.matchAll(/data-movcues-checklist-item-id\s*=\s*["']([^"']+)["']/gi)).map(match => match[1]);
    definition.items.forEach(item => { if (markers.filter(id => id === item.id).length !== 1)
        ctx.addIssue({ code: "custom", path: ["builder", "html"], message: `Checklist item ${item.id} must appear exactly once` }); });
    markers.forEach(id => { if (!ids.has(id))
        ctx.addIssue({ code: "custom", path: ["builder", "html"], message: `Unknown Checklist item marker ${id}` }); });
});
export const createExperienceSchema = z.object({
    kind: z.enum(["guide", "widget", "checklist"]),
    widgetType: z.enum(["anchored_card", "toast", "cursor_follow", "modal", "slideout", "hotspot", "banner", "survey", "geo_agent"]).nullable().optional(),
    builderMode: z.enum(["grapesjs", "onsite", "geo_agent"]).default("grapesjs"),
    guidePattern: z.enum(["anchored_card", "modal"]).optional(),
    guideCreation: z.enum(["guided_capture", "skill_demonstration"]).optional(),
    name: z.string().trim().min(1).max(200),
    buildPageId: z.string().min(1).max(64).nullable().optional(),
    buildUrl: z.url().max(2000).nullable().optional(),
    template: z.string().trim().min(1).max(100).regex(/^[a-z0-9-]+$/).default("blank"),
    theme: z.discriminatedUnion("source", [
        z.object({ source: z.literal("template"), preset: z.enum(["minimal", "modern", "soft", "dark"]).optional() }).strict(),
        z.object({ source: z.literal("site"), preset: z.enum(["minimal", "modern", "soft", "dark"]).optional() }).strict(),
        z.object({ source: z.literal("preset"), preset: z.enum(["minimal", "modern", "soft", "dark"]) }).strict(),
        z.object({ source: z.literal("saved"), presetId: z.string().min(1).max(100) }).strict(),
    ]).optional(),
    useBuildPageAsTarget: z.boolean().default(false),
}).strict().superRefine((value, ctx) => {
    if (value.guideCreation && (value.kind !== "guide" || value.builderMode !== "onsite" || SAVED_LAYOUT_ID.test(value.template)))
        ctx.addIssue({ code: "custom", path: ["guideCreation"], message: "Guided Capture requires an on-site guide with a compatible built-in layout" });
    if (value.kind === "widget" && !value.widgetType)
        ctx.addIssue({ code: "custom", path: ["widgetType"], message: "widgetType is required" });
    if (value.kind !== "widget" && value.widgetType)
        ctx.addIssue({ code: "custom", path: ["widgetType"], message: `${value.kind}s do not have a widgetType` });
    if (value.kind !== "guide" && value.guidePattern)
        ctx.addIssue({ code: "custom", path: ["guidePattern"], message: "guidePattern is only valid for guides" });
    const geo = value.widgetType === "geo_agent";
    if (geo !== (value.builderMode === "geo_agent"))
        ctx.addIssue({ code: "custom", path: ["builderMode"], message: "Geo Agent requires its configuration editor" });
    if (geo && (value.buildPageId || value.buildUrl || value.useBuildPageAsTarget || value.theme))
        ctx.addIssue({ code: "custom", path: ["buildUrl"], message: "Configure Geo Agent placement after creation" });
    if (value.widgetType === "survey" && value.useBuildPageAsTarget && !value.buildPageId && !value.buildUrl)
        ctx.addIssue({ code: "custom", path: ["buildUrl"], message: "Choose a page to use it as a targeting rule" });
    if (!geo && value.widgetType !== "survey" && (value.kind !== "checklist" || value.builderMode === "onsite") && !value.buildPageId && !value.buildUrl)
        ctx.addIssue({ code: "custom", path: ["buildUrl"], message: "a build page or URL is required" });
    const legacyChecklistPreset = value.kind === "checklist" && ["default", "minimal", "soft", "compact"].includes(value.template);
    if (value.template !== "blank" && !legacyChecklistPreset && !SAVED_LAYOUT_ID.test(value.template) && !resolveTemplate(value.template, value.kind, geo ? null : value.widgetType))
        ctx.addIssue({ code: "custom", path: ["template"], message: "template is not available for this experience type" });
    if (value.builderMode === "grapesjs" && value.template !== "blank" && !legacyChecklistPreset)
        ctx.addIssue({ code: "custom", path: ["template"], message: "bundled visual templates require the on-site builder" });
});
export const updateDraftSchema = z.object({
    name: z.string().trim().min(1).max(200).optional(),
    definition: z.unknown().optional(),
    composition: z.unknown().optional(),
    settings: z.object({
        targeting: z.union([targetingSchema, checklistTargetingSchema]),
        flow: z.discriminatedUnion("kind", [
            z.object({
                kind: z.literal("guide"),
                steps: z.array(z.object({
                    id: guideStepFields.id,
                    label: guideStepFields.label,
                    advance: guideStepFields.advance,
                    presentation: guideStepFields.presentation,
                    behavior: guideStepFields.behavior,
                    seed: guideStepSchema.optional(),
                }).strict()).min(1).max(20),
            }).strict(),
            z.object({
                kind: z.literal("survey"),
                steps: z.array(z.object({ id: surveyIdSchema, branching: surveyBranchingSchema.optional() }).strict()).min(1).max(20),
            }).strict(),
        ]).optional(),
    }).strict().optional(),
    revision: z.number().int().positive().optional(),
}).strict().superRefine((value, ctx) => {
    if (value.name === undefined && value.definition === undefined && value.settings === undefined && value.composition === undefined)
        ctx.addIssue({ code: "custom", message: "at least one field is required" });
    if (value.composition !== undefined && (value.definition !== undefined || value.settings !== undefined))
        ctx.addIssue({ code: "custom", path: ["composition"], message: "composition must be submitted on its own" });
    if (value.definition !== undefined && value.settings !== undefined)
        ctx.addIssue({ code: "custom", path: ["settings"], message: "definition and settings cannot be updated together" });
    if ((value.definition !== undefined || value.settings !== undefined || value.composition !== undefined) && value.revision === undefined)
        ctx.addIssue({ code: "custom", path: ["revision"], message: "revision is required for draft changes" });
});
export const manifestQuerySchema = z.object({
    url: z.url().max(2000),
    anonymousId: z.string().min(1).max(200),
    trackedUserId: z.string().min(1).max(200).optional(),
    sessionId: z.string().min(1).max(200),
    trigger: z.string().min(1).max(200).optional(),
    activeGuideId: z.string().min(1).max(64).optional(),
    activeGuideVersionId: z.string().min(1).max(64).optional(),
}).refine(value => Boolean(value.activeGuideId) === Boolean(value.activeGuideVersionId), { message: "active Guide ID and version must be provided together" });
export const impressionSchema = z.object({
    experienceId: z.string().min(1).max(64),
    versionId: z.string().min(1).max(64),
    anonymousId: z.string().min(1).max(200).optional(),
    trackedUserId: z.string().min(1).max(200).optional(),
    sessionId: z.string().min(1).max(200).optional(),
    pageViewId: z.string().min(1).max(200).optional(),
    event: z.enum(["shown", "dismissed", "completed", "action", "interaction"]),
    eventType: z.enum(["experience_shown", "guide_step_shown", "guide_step_completed", "guide_completed", "guide_dismissed", "survey_started", "survey_step_completed", "survey_submitted", "survey_abandoned", "widget_interacted", "widget_dismissed"]).optional(),
    impressionId: z.string().min(1).max(64).optional(),
    stepId: z.string().min(1).max(64).optional(),
    stepIndex: z.number().int().min(0).max(1000).optional(),
    durationMs: z.number().int().min(0).max(86_400_000).optional(),
    action: z.string().min(1).max(80).optional(),
    timestamp: z.number().int().positive().default(() => Date.now()),
    launchContext: z.object({ launchSource: z.enum(["api", "checklist"]), sourceExperienceId: z.string().min(1).max(64).optional(), sourceItemId: z.string().min(1).max(64).optional() }).strict().optional(),
}).superRefine((value, ctx) => {
    if (value.event !== "shown" && !value.impressionId)
        ctx.addIssue({ code: "custom", path: ["impressionId"], message: "impression ID is required" });
    if (value.eventType?.startsWith("guide_step_") && (!value.stepId || value.stepIndex === undefined))
        ctx.addIssue({ code: "custom", path: ["stepId"], message: "Guide step events require a step ID and index" });
    if (value.launchContext?.launchSource === "checklist" && (!value.launchContext.sourceExperienceId || !value.launchContext.sourceItemId))
        ctx.addIssue({ code: "custom", path: ["launchContext"], message: "Checklist launch attribution is incomplete" });
});
const surveyAnswerValueSchema = z.union([z.string().max(10_000), z.array(z.string().max(64)).max(20), z.number().int()]);
const surveyIdentityShape = {
    experienceId: z.string().min(1).max(64), versionId: z.string().min(1).max(64), impressionId: z.string().min(1).max(64),
    anonymousId: z.string().min(1).max(200), sessionId: z.string().min(1).max(200), trackedUserId: z.string().min(1).max(200).optional(),
};
export const createSurveyResponseSchema = z.object(surveyIdentityShape).strict();
export const updateSurveyResponseSchema = z.object({
    ...surveyIdentityShape,
    currentStepId: z.string().min(1).max(64).nullable().optional(),
    answers: z.record(z.string().min(1).max(64), surveyAnswerValueSchema),
    submitted: z.boolean().optional(),
    abandoned: z.boolean().optional(),
}).strict().refine(value => !(value.submitted && value.abandoned), "a response cannot be submitted and abandoned together");
export function definitionSchemaFor(kind, widgetType) {
    if (kind === "guide")
        return guideDefinitionSchema;
    if (kind === "checklist")
        return checklistDefinitionSchema;
    if (widgetType === "geo_agent")
        return geoAgentDefinitionSchema;
    return widgetDefinitionSchema.superRefine((definition, ctx) => {
        if (widgetType === "survey" && !definition.survey)
            ctx.addIssue({ code: "custom", path: ["survey"], message: "survey config is required for survey widgets" });
        if (definition.survey?.presentation === "structured" && definition.builder)
            ctx.addIssue({ code: "custom", path: ["builder"], message: "Structured surveys use the shared survey container" });
        if (widgetType !== "survey" && definition.survey)
            ctx.addIssue({ code: "custom", path: ["survey"], message: "survey config is only supported by survey widgets" });
        if (definition.builder && rawOnsiteDocument(definition.builder) !== undefined)
            validateCompiledOnsiteBuilder(definition.builder, definition.content, (widgetType ?? "modal"), false).filter(message => !message.includes("does not match")).forEach(message => ctx.addIssue({ code: "custom", path: ["builder"], message }));
        else if (widgetType !== "survey") {
            if (!definition.content.heading.trim())
                ctx.addIssue({ code: "custom", path: ["content", "heading"], message: "heading is required for legacy content" });
            if (!definition.content.body.trim())
                ctx.addIssue({ code: "custom", path: ["content", "body"], message: "body is required for legacy content" });
        }
    });
}
//# sourceMappingURL=validation.js.map