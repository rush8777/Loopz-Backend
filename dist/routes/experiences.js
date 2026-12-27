import { handleEditorAiChat } from "./editor-ai-chat.js";
import { defaultThemeLayoutKey } from "../lib/themes/widgetPresentation.js";
import { generateSurveyProposal } from "../lib/experiences/structuredSurveyAi.js";
import { deliveryConfig, geoAgentConfig } from "../lib/geoAgent/config.js";
import { skillRegistration } from "../lib/skills/contracts.js";
import { registerSkill } from "../lib/skills/registry.js";
import { entryPathForGuide } from "../lib/skills/metadata.js";
import { captureBuildPageRules } from "../lib/experiences/guideCapture.js";
import { GUIDE_CAPTURE_PLACEHOLDER, isPendingGuideCapture } from "../lib/experiences/guideCaptureContract.js";
import { env } from "../config.js";
import { DraftWriteError, onsiteCompatible, saveExperienceDraft, validateReferences, assertNewDefinitionFeatures } from "../lib/experiences/draftWrites.js";
import crypto from "node:crypto";
import { and, desc, eq, gte, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { aiProviderUsage, experienceEditorSessions, guideCaptureCheckpoints, experiences, experienceVersions, pageDefinitions, sites, siteExperienceTemplates, siteStylePresets, siteThemes } from "../db/schema.js";
import { authenticate } from "../middleware/authenticate.js";
import { requireOrgRole } from "../middleware/requireOrgRole.js";
import { createExperienceSchema, definitionSchemaFor, guidePublishIssues, updateDraftSchema } from "../lib/experiences/validation.js";
import { guideStepRequiresTarget } from "../lib/experiences/types.js";
import { isChecklistDefinition } from "../lib/experiences/types.js";
import { initialChecklistDefinition } from "../lib/experiences/checklistPresets.js";
import { defaultWidgetSize, widgetSizeIsValid } from "../lib/experiences/widgetSizing.js";
import { getExperienceAnalytics, listExperienceAnalytics, listSurveyResponses } from "../lib/experiences/analytics.js";
import { runEntitlementTransaction } from "../db/transaction.js";
import { assertSubscriptionActive, createEntitlementService } from "../lib/entitlements/service.js";
import { sendEntitlementError } from "../lib/entitlements/http.js";
import { applyOnsiteDocument, createBlock, createOnsiteChecklistDocument, createOnsiteDocument, duplicateDocument, emptyCell, inheritThemeDefaults, listBlocks, onsiteDocumentFromBuilder, remapWidgetStyle } from "../lib/experiences/onsiteDocument.js";
import { glacierWelcomeArt } from "../lib/experiences/glacierWelcomeArt.js";
import { glacierCursorFollower } from "../lib/experiences/glacierCursorFollower.js";
import { isSourceAuthored } from "../lib/experiences/sourceMarkup.js";
import { onsiteId } from "../lib/experiences/onsiteDocument.js";
import { EXPERIENCE_TEMPLATES, SAVED_LAYOUT_ID, resolveTemplate, templatesFor } from "../lib/experiences/templateRegistry.js";
import { applyExperienceLayout, captureExperienceLayout } from "../lib/experiences/layoutTemplate.js";
import { presetTokens } from "../lib/themes/presets.js";
import { authoringThemeSnapshot, THEME_COMPONENTS } from "../lib/themes/types.js";
import { siteThemeTokensSchema } from "../lib/themes/validation.js";
const SUPPORTED_WIDGET_TYPES = ["anchored_card", "toast", "cursor_follow", "modal", "slideout", "hotspot", "banner", "survey", "geo_agent"];
async function loadSiteInOrg(db, siteId, orgId) {
    const [site] = await db.select().from(sites).where(eq(sites.id, siteId)).limit(1);
    return site?.orgId === orgId ? site : null;
}
async function loadExperience(db, siteId, experienceId) {
    const [row] = await db.select().from(experiences).where(eq(experiences.id, experienceId)).limit(1);
    return row?.siteId === siteId ? row : null;
}
async function experienceNameExists(db, siteId, name, excludeId) {
    const rows = await db.select({ id: experiences.id, name: experiences.name }).from(experiences).where(eq(experiences.siteId, siteId));
    const normalizedName = name.toLowerCase();
    return rows.some((row) => row.id !== excludeId && row.name.toLowerCase() === normalizedName);
}
function siteOrigin(domain) {
    if (!domain)
        return null;
    try {
        return new URL(/^https?:\/\//i.test(domain) ? domain : `https://${domain}`).origin;
    }
    catch {
        return null;
    }
}
function urlBelongsToSite(url, domain) {
    const origin = siteOrigin(domain);
    if (!origin)
        return false;
    try {
        return new URL(url).origin === origin;
    }
    catch {
        return false;
    }
}
function deriveBuildUrl(domain, rules) {
    const origin = siteOrigin(domain);
    if (!origin)
        return null;
    const rule = rules.find((item) => item.kind === "include");
    if (!rule)
        return origin;
    const path = rule.value.replace(/\*/g, "").trim();
    return new URL(path.startsWith("/") ? path : "/", origin).toString();
}
const DEFAULT_DESIGN = {
    width: "md",
    theme: { background: "#ffffff", foreground: "#111827", primary: "#2563eb", borderRadius: "md" },
};
function targeting(pageRules) {
    return { pageRules, audience: { type: "all" }, trigger: { type: "page_load" }, frequency: { mode: "once" }, priority: 0 };
}
function escapeBuilderText(value) {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;");
}
function onsiteBuilder(content, widgetType, template, omitAction = false) {
    const document = createOnsiteDocument(content.primaryAction?.type === "next_step");
    const [headingCell, bodyCell, buttonCell] = document.root.children;
    const heading = headingCell.block;
    const body = bodyCell.block;
    const button = buttonCell.block;
    if (heading?.type === "heading")
        heading.html = escapeBuilderText(content.heading);
    if (body?.type === "text")
        body.html = escapeBuilderText(content.body);
    const action = content.primaryAction;
    if (button?.type === "button" && action) {
        const id = button.action.id;
        button.label = action.label;
        if (action.type === "open_url" && action.url)
            button.action = { id, type: "open_url", url: action.url };
        else if (action.type === "track_event" && action.eventName)
            button.action = { id, type: "track_event", eventName: action.eventName };
        else
            button.action = { id, type: action.type === "next_step" ? "next_step" : "dismiss" };
    }
    if (template && button?.type === "button") {
        document.root.gap = widgetType === "modal" ? 14 : 8;
        button.align = "left";
        if (widgetType === "anchored_card" || widgetType === "banner") {
            document.root.padding = { top: 0, right: 0, bottom: 0, left: 0 };
        }
        if (widgetType === "anchored_card") {
            document.root.gap = 6;
            headingCell.padding.right = 24;
        }
        if (widgetType === "slideout") {
            document.root.gap = 16;
            document.root.padding = { top: 28, right: 4, bottom: 34, left: 4 };
        }
        if (content.secondaryAction) {
            const secondary = createBlock("button");
            if (secondary.type === "button") {
                secondary.label = content.secondaryAction.label;
                secondary.variant = "secondary";
                secondary.align = "left";
                const secondaryCell = emptyCell(secondary);
                secondaryCell.sizing = { mode: "hug" };
                buttonCell.sizing = { mode: "hug" };
                document.root.children[2] = {
                    ...emptyCell(), direction: "row", align: "start", gap: 8,
                    responsiveStack: true, children: [buttonCell, secondaryCell],
                };
            }
        }
        if (template.artwork) {
            const image = createBlock("image");
            if (image.type === "image") {
                image.src = glacierWelcomeArt;
                image.radius = 14;
                document.root.children.splice(2, 0, emptyCell(image));
            }
        }
        if (widgetType === "banner") {
            document.root.direction = "row";
            document.root.align = "center";
            document.root.gap = 12;
            document.root.children = [{ ...emptyCell(), gap: 1, children: [headingCell, bodyCell] }, { ...buttonCell, sizing: { mode: "hug" } }];
        }
    }
    if (omitAction)
        document.root.children = document.root.children?.filter(cell => cell !== buttonCell && (widgetType !== "cursor_follow" || cell !== headingCell));
    const builder = { version: 1, projectData: {}, html: "", css: "" };
    applyOnsiteDocument(builder, inheritThemeDefaults(document), widgetType);
    builder.projectData.defaultThemeLayout = defaultThemeLayoutKey(builder.html, builder.css);
    builder.projectData.defaultThemeStyle = defaultThemeLayoutKey("", builder.css);
    return builder;
}
function applyFlowSettings(definition, flow) {
    if (flow.kind === "guide" && "steps" in definition) {
        if (isPendingGuideCapture(definition) || isPendingGuideCapture(flow))
            throw new DraftWriteError(409, "guided_capture_pending");
        const saved = new Map(definition.steps.map(step => [step.id, step]));
        const steps = flow.steps.map(step => {
            const previous = saved.get(step.id);
            if (previous) {
                // The Live Editor owns the authored content, target and theme.
                return { ...previous, label: step.label, advance: step.advance, presentation: step.presentation, behavior: step.behavior };
            }
            const seed = step.seed;
            if (!seed || seed.id !== step.id)
                throw new DraftWriteError(400, "invalid_flow_step");
            const pattern = seed.pattern ?? "anchored_card";
            const builder = seed.builder ?? onsiteBuilder(seed.content, pattern);
            const document = seed.builder && onsiteDocumentFromBuilder(builder);
            if (document && !isSourceAuthored(builder)) {
                const copy = { ...builder };
                const duplicate = duplicateDocument(document);
                const presentation = copy.projectData.widgetPresentation;
                if (presentation)
                    copy.projectData = { ...copy.projectData, widgetPresentation: {
                            version: 1, css: remapWidgetStyle(presentation.css, document, duplicate),
                        } };
                const { content } = applyOnsiteDocument(copy, duplicate, pattern);
                return { ...seed, pattern, content, builder: copy };
            }
            return { ...seed, pattern, builder };
        });
        return { ...definition, steps };
    }
    if (flow.kind === "survey" && "survey" in definition && definition.survey) {
        const saved = new Map(definition.survey.steps.map(step => [step.id, step]));
        const steps = flow.steps.map(({ id, branching }) => {
            const previous = saved.get(id);
            if (!previous)
                throw new DraftWriteError(400, "invalid_flow_step");
            return { ...previous, branching };
        });
        return { ...definition, survey: { ...definition.survey, steps } };
    }
    throw new DraftWriteError(400, "invalid_flow_kind");
}
function initialDefinition(kind, widgetType, pageRules, siteTheme, builderMode = "grapesjs", guidePattern = "anchored_card") {
    if (kind === "checklist")
        return initialChecklistDefinition("default", siteTheme);
    const content = {
        heading: widgetType === "cursor_follow" && builderMode === "onsite" ? "" : kind === "guide" ? "Welcome" : "A helpful message",
        body: "Add a concise message for your visitors.",
        ...(builderMode === "onsite" && widgetType !== "cursor_follow" ? { primaryAction: { label: kind === "guide" ? "Next" : "Got it", type: kind === "guide" ? "next_step" : "dismiss" } } : {}),
    };
    if (kind === "guide") {
        const behavior = guidePattern === "modal"
            ? { dismissible: true, layer: { mode: "always_on_top" } }
            : { placement: "auto", alignment: "center", offset: 8, pointer: { enabled: true, size: 10 }, dismissible: true, layer: { mode: "auto" } };
        return { steps: [{ id: onsiteId("step"), pattern: guidePattern, content, ...(builderMode === "onsite" ? { builder: onsiteBuilder(content, guidePattern) } : {}), behavior }], design: themedDesign(siteTheme), behavior: { layer: { mode: "auto" } }, targeting: targeting(pageRules) };
    }
    const definition = {
        content,
        design: { ...themedDesign(siteTheme), size: defaultWidgetSize(widgetType) },
        behavior: {
            dismissible: true,
            showCloseButton: widgetType !== "cursor_follow",
            layer: { mode: widgetType === "modal" ? "always_on_top" : "auto" },
            ...(widgetType === "toast" ? { toastPosition: "bottom-right", autoDismissMs: null } : {}),
            ...(widgetType === "cursor_follow" ? { cursorOffset: { x: 16, y: 16 } } : {}),
            ...(widgetType === "anchored_card" || widgetType === "hotspot" ? { placement: "auto", alignment: "center", offset: 8 } : {}),
            ...(widgetType === "anchored_card" ? { pointer: { enabled: true, size: 10 } } : {}),
            ...(widgetType === "modal" || widgetType === "survey" ? { modalLayout: "center", backdrop: true, backdropOpacity: 0.45, closeOnBackdrop: false } : {}),
            ...(widgetType === "slideout" ? { slideoutPosition: "bottom-right", backdrop: false, backdropOpacity: 0.35, closeOnBackdrop: false } : {}),
            ...(widgetType === "banner" ? { bannerPosition: "top", bannerDisplayMode: "inline" } : {}),
            ...(widgetType === "hotspot" ? { hotspotStyle: "pulse", hotspotColor: siteTheme?.colors.primary ?? DEFAULT_DESIGN.theme.primary } : {}),
        },
        targeting: targeting(pageRules),
        ...(builderMode === "onsite" && widgetType !== "survey" ? { builder: onsiteBuilder(content, widgetType, undefined, widgetType === "cursor_follow") } : {}),
    };
    if (widgetType === "survey" && "content" in definition) {
        const firstId = `survey_step_${crypto.randomBytes(6).toString("hex")}`;
        const secondId = `survey_step_${crypto.randomBytes(6).toString("hex")}`;
        const ratingId = `question_${crypto.randomBytes(6).toString("hex")}`;
        const detailId = `question_${crypto.randomBytes(6).toString("hex")}`;
        definition.content = { heading: "", body: "" };
        definition.survey = {
            presentation: "structured", showProgress: true, allowBack: true, submitLabel: "Submit feedback",
            steps: [
                {
                    id: firstId,
                    content: { heading: "How easy was it to complete this task?", body: "Your feedback helps us improve the experience." },
                    questions: [
                        { id: ratingId, type: "rating", label: "How easy was it to complete this task?", required: true, min: 1, max: 5 },
                        { id: detailId, type: "long_text", label: "What was the most challenging part?", required: false, placeholder: "Tell us more (optional)", maxLength: 2000 },
                    ],
                },
                {
                    id: secondId,
                    content: { heading: "Anything else to share?", body: "Add more questions here, or use this as a simple follow-up slide." },
                    questions: [],
                },
            ],
        };
    }
    return definition;
}
function themedDesign(theme) {
    if (!theme)
        return DEFAULT_DESIGN;
    return { width: "md", theme: { background: theme.colors.background, foreground: theme.colors.text, primary: theme.colors.primary, borderRadius: (theme.radii.md <= 6 ? "sm" : theme.radii.md >= 18 ? "lg" : "md"), spacing: theme.spacing, siteTheme: theme } };
}
function visualTheme(template, component, requested, captured, saved) {
    const defaults = authoringThemeSnapshot(presetTokens(template?.preset ?? "modern"), component);
    if (saved)
        return { tokens: saved.tokens, state: { source: "preset", savedStyleId: saved.id, ...(template ? { templateId: template.id } : {}), templateTokens: defaults, baseTokens: structuredClone(saved.tokens), overrides: {} } };
    const source = requested?.source ?? (captured ? "site" : "template");
    const base = source === "site" && captured ? structuredClone(captured) : source === "preset" ? authoringThemeSnapshot(presetTokens(requested?.preset ?? "modern"), component) : structuredClone(defaults);
    return { tokens: base, state: { source, ...(source === "preset" ? { preset: requested?.preset ?? "modern" } : {}), ...(template ? { templateId: template.id } : {}), templateTokens: defaults, baseTokens: structuredClone(base), overrides: {} } };
}
function applyDesign(definition, design, state, templateId) {
    if ("geoAgent" in definition)
        return;
    if ("items" in definition)
        definition.design = design;
    else
        definition.design = design;
    definition.visualTheme = state;
    if (templateId)
        definition.template = { id: templateId, version: 1 };
}
function preserveCursorFollowerLayout(definition) {
    if (!("content" in definition) || !definition.builder || definition.builder.html !== glacierCursorFollower.builder.html)
        return;
    const theme = definition.design.theme.siteTheme;
    if (theme?.presentations?.cursor_follow) {
        const copy = structuredClone(theme);
        if (copy.presentations?.cursor_follow)
            delete copy.presentations.cursor_follow.html;
        definition.design.theme.siteTheme = copy;
    }
}
function widgetTemplateCopy(id) {
    const copy = {
        "widget-welcome-modal": { heading: "Welcome — let's get you set up", body: "Discover the essentials and reach your first win in just a few minutes.", action: "Show me around" },
        "widget-feature-announcement": { heading: "A faster way to finish your work", body: "Meet the redesigned workflow that keeps your team focused and moving.", action: "Explore the update" },
        "widget-upgrade-slideout": { heading: "Unlock more for your team", body: "Upgrade to collaborate without limits and access advanced insights.", action: "View plans" },
        "widget-feature-tooltip": { heading: "New: saved views", body: "Save this filtered view and return to it whenever you need it.", action: "Got it" },
        "widget-notification-toast": { heading: "Changes saved", body: "Your latest updates are ready for the team.", action: "Dismiss" },
        "widget-announcement-banner": { heading: "A new update is available", body: "Take a quick look at what changed.", action: "Got it" },
        "widget-feature-hotspot": { heading: "Find it here", body: "Open this control whenever you need it.", action: "Got it" },
        "widget-cursor-hint": { heading: "Choose an item", body: "Select an item to see its details.", action: "Got it" },
    };
    return copy[id] ?? { heading: "A helpful message", body: "Add a concise message for your visitors.", action: "Got it" };
}
function guideTemplateSteps(id) {
    if (id === "guide-feature-discovery")
        return [
            { pattern: "modal", heading: "Discover a smarter workflow", body: "We'll show you one useful feature and where it fits in your day." },
            { pattern: "anchored_card", heading: "Find it right here", body: "Use this control to open the feature whenever you need it." },
            { pattern: "modal", heading: "You're ready", body: "Try it now and make the workflow your own." },
        ];
    if (id === "guide-product-tour")
        return [
            { pattern: "modal", heading: "Your product tour", body: "Take a quick look at the areas that help teams move faster." },
            { pattern: "anchored_card", heading: "Keep work organized", body: "Use this area to find, filter, and manage active work." },
            { pattern: "anchored_card", heading: "See progress clearly", body: "Review progress and spot anything that needs attention." },
            { pattern: "modal", heading: "Tour complete", body: "You're ready to explore. You can reopen this tour whenever you need it." },
        ];
    return [
        { pattern: "modal", heading: "Welcome aboard", body: "Let's complete the essentials so you can get value right away." },
        { pattern: "modal", heading: "Make it yours", body: "Set your preferences and invite teammates when you're ready." },
        { pattern: "modal", heading: "Create your first win", body: "Start the core workflow now — we'll keep the next step clear." },
    ];
}
function question(type, label, required = false) {
    const id = onsiteId("question");
    if (type === "single_choice" || type === "multiple_choice")
        return { id, type, label, required, options: ["Very useful", "Somewhat useful", "Not useful yet"].map(labelValue => ({ id: onsiteId("option"), label: labelValue })) };
    if (type === "rating")
        return { id, type, label, required, min: 1, max: 5 };
    if (type === "nps")
        return { id, type, label, required };
    return { id, type, label, required, placeholder: "Share a little more…", maxLength: type === "short_text" ? 500 : 2000 };
}
function surveyQuestions(id) {
    if (id === "survey-nps")
        return [
            { heading: "How likely are you to recommend us?", body: "Choose a score from 0 to 10.", questions: [question("nps", "How likely are you to recommend us to a friend or colleague?", true)] },
            { heading: "What shaped your score?", body: "Your feedback helps us focus on what matters.", questions: [question("long_text", "What is the main reason for your score?")] },
        ];
    if (id === "survey-feature-feedback")
        return [
            { heading: "How is this feature working for you?", body: "Tell us what helps and what could be better.", questions: [question("single_choice", "How useful is this feature?", true), question("long_text", "What would improve it most?")] },
        ];
    return [
        {
            heading: "How was your experience?",
            body: "Tell us what worked well and what we can improve.",
            questions: [question("rating", "Overall satisfaction", true), question("long_text", "What could we improve?")],
        },
    ];
}
function checklistCopy(id) {
    const rows = id === "checklist-account-setup" ? [
        ["Complete your profile", "Add the details teammates use to recognize you."], ["Secure your account", "Review sign-in and recovery settings."], ["Invite a teammate", "Bring one collaborator into the workspace."],
    ] : id === "checklist-product-activation" ? [
        ["Connect your data", "Bring in the source that powers your workflow."], ["Create your first project", "Set up a real workspace for your team."], ["Complete the core action", "Finish one workflow from start to result."],
    ] : [
        ["Personalize your workspace", "Choose the settings that fit how you work."], ["Create your first item", "Turn an idea into a real piece of work."], ["Share it with your team", "Invite someone to review or collaborate."],
    ];
    return { title: id === "checklist-account-setup" ? "Set up your account" : id === "checklist-product-activation" ? "Activate your workspace" : "Getting started", description: "Get your workspace ready in a few steps.", items: rows.map(([title, description]) => ({ id: onsiteId("item"), title, description, action: { type: "none" }, completion: { type: "item_clicked" } })), completionMessage: { title: "You're all set", description: "Everything is ready for your next step.", acknowledgeLabel: "Continue" } };
}
function instantiateTemplate(definition, kind, widgetType, templateId, theme) {
    if (templateId === "blank")
        return definition;
    if (kind === "checklist" && "items" in definition) {
        const copy = checklistCopy(templateId);
        Object.assign(definition, copy);
        applyOnsiteDocument(definition.builder, createOnsiteChecklistDocument(definition), "checklist", undefined, definition);
        return definition;
    }
    if (kind === "guide" && "steps" in definition) {
        definition.steps = guideTemplateSteps(templateId).map((spec, index, all) => {
            const content = { heading: spec.heading, body: spec.body, primaryAction: { label: index === all.length - 1 ? "Finish" : "Next", type: index === all.length - 1 ? "dismiss" : "next_step" } };
            return { id: onsiteId("step"), label: spec.heading, pattern: spec.pattern, content, builder: onsiteBuilder(content, spec.pattern), advance: { type: "button" }, behavior: spec.pattern === "modal" ? { dismissible: true } : { placement: "auto", alignment: "center", offset: 8, pointer: { enabled: true, size: 10 }, dismissible: true } };
        });
        return definition;
    }
    if (kind === "widget" && widgetType === "survey" && "content" in definition) {
        const steps = surveyQuestions(templateId);
        const submitLabel = "Submit feedback";
        definition.survey = { presentation: "structured", showProgress: steps.length > 1, allowBack: true, submitLabel, steps: steps.map(spec => ({
                id: `survey_step_${crypto.randomBytes(6).toString("hex")}`,
                content: { heading: spec.heading, body: spec.body },
                questions: spec.questions,
            })) };
        return definition;
    }
    if (kind === "widget" && "content" in definition) {
        const copy = widgetTemplateCopy(templateId);
        const upgrade = templateId === "widget-upgrade-slideout";
        const welcome = templateId === "widget-welcome-modal";
        definition.content = {
            heading: widgetType === "cursor_follow" ? "" : copy.heading,
            body: widgetType === "cursor_follow" ? "Add supporting text for your visitors." : copy.body,
            ...(widgetType !== "cursor_follow" ? { primaryAction: upgrade ? { label: copy.action, type: "open_url", url: "https://example.com/plans" } : { label: copy.action, type: "dismiss" } } : {}),
            ...(welcome || upgrade ? { secondaryAction: { label: "Maybe later", type: "dismiss" } } : {}),
        };
        if (widgetType === "banner")
            definition.behavior.showCloseButton = false;
        definition.builder = onsiteBuilder(definition.content, widgetType ?? "modal", { artwork: welcome && theme.surfaceFinish === "glass" }, widgetType === "cursor_follow");
        if (widgetType === "cursor_follow") {
            definition.builder = structuredClone(glacierCursorFollower.builder);
            const document = onsiteDocumentFromBuilder(definition.builder);
            for (const block of listBlocks(document.root))
                if (block.type === "text")
                    block.inheritTypography = true;
            definition.content = applyOnsiteDocument(definition.builder, document, widgetType).content;
        }
    }
    return definition;
}
const PREVIEW_TARGET = { primarySelector: "#theme-preview-target", fallbackSelectors: [], reliability: "reliable" };
function savedTemplateSummary(template) {
    const { layout } = template;
    return {
        id: template.id, name: template.name, version: 1, category: layout.kind, description: layout.visual ? "Saved design" : "Saved layout",
        ...(template.defaultComponent && { defaultComponent: template.defaultComponent }),
        ...(layout.kind === "widget" ? { widgetType: layout.widgetType } : layout.kind === "survey" ? { widgetType: "survey" } : {}),
        accent: "#4f46e5", surface: "#f8fafc", preset: "modern",
    };
}
function layoutComponent(layout) {
    return layout.kind === "widget" ? layout.widgetType : layout.kind;
}
function applyReusableVisual(layout, selected) {
    if (!layout?.visual)
        return selected;
    const state = structuredClone(selected.state);
    // The saved composition owns the layout. It inherits the brand tokens
    // without a legacy theme presentation substituting a different design.
    delete state.baseTokens.presentations;
    delete state.templateTokens.presentations;
    state.overrides = structuredClone(layout.visual.overrides);
    const tokens = structuredClone(state.baseTokens);
    const overrides = state.overrides;
    if (overrides.primary) {
        tokens.colors.primary = overrides.primary;
        if (tokens.shared?.primaryButton)
            tokens.shared.primaryButton.background = overrides.primary;
    }
    if (overrides.secondary)
        tokens.colors.surface = overrides.secondary;
    if (overrides.background)
        tokens.colors.background = overrides.background;
    if (overrides.text)
        tokens.colors.text = overrides.text;
    if (overrides.bodyFontFamily)
        tokens.typography.bodyFontFamily = overrides.bodyFontFamily;
    if (overrides.headingFontFamily)
        tokens.typography.headingFontFamily = overrides.headingFontFamily;
    if (overrides.bodyFontSize)
        tokens.typography.bodyFontSize = overrides.bodyFontSize;
    if (overrides.headingFontSize)
        tokens.typography.headingFontSize = overrides.headingFontSize;
    if (overrides.radius !== undefined)
        tokens.radii = {
            sm: overrides.radius / 2, md: overrides.radius, lg: Math.min(100, overrides.radius * 1.5),
        };
    if (overrides.buttonRadius !== undefined) {
        tokens.radii.md = overrides.buttonRadius;
        if (tokens.shared?.primaryButton)
            tokens.shared.primaryButton.radius = overrides.buttonRadius;
        if (tokens.shared?.secondaryButton)
            tokens.shared.secondaryButton.radius = overrides.buttonRadius;
    }
    if (overrides.shadow)
        tokens.shadows = { sm: overrides.shadow, md: overrides.shadow };
    if (overrides.spacing !== undefined)
        tokens.spacing = overrides.spacing;
    return { tokens, state };
}
function matchesLayout(layout, kind, widgetType) {
    if (kind === "widget" && widgetType === "survey")
        return layout.kind === "survey";
    return layout.kind === kind && (layout.kind !== "widget" || layout.widgetType === widgetType);
}
const themePreviewSamples = new Map();
function themePreview(component, theme, saved) {
    if (component === "geo_agent") {
        const config = geoAgentConfig.parse({ schemaVersion: 1, themeSnapshot: theme, appearance: {
                name: "Geo Agent", theme: "light", brandColor: /^#[0-9a-f]{6}$/i.test(theme.colors.primary) ? theme.colors.primary : "#2563eb",
                welcome: "Hi! How can I help?", launcher: "label",
            } });
        return { id: component, versionId: "theme-preview", kind: "widget", widgetType: "geo_agent", priority: 0,
            definition: { configuration: deliveryConfig(config) }, templateName: "Geo Agent", customDefault: false };
    }
    const tokens = authoringThemeSnapshot(theme, component);
    const kind = component === "guide" || component === "checklist" ? component : "widget";
    const widgetType = kind === "widget" ? component : null;
    const template = saved ? savedTemplateSummary(saved) : templatesFor(kind, widgetType)[0];
    const sampleKey = component === "modal" && theme.surfaceFinish === "glass" ? "modal-glass" : component;
    let sample = saved ? undefined : themePreviewSamples.get(sampleKey);
    if (!sample) {
        const base = initialDefinition(kind, widgetType, [], undefined, "onsite");
        const definition = saved ? base : instantiateTemplate(base, kind, widgetType, template?.id ?? "blank", tokens);
        if (saved)
            applyExperienceLayout(definition, saved.layout);
        let stepId;
        if ("steps" in definition) {
            const step = definition.steps.find(step => step.pattern === "anchored_card") ?? definition.steps[0];
            if (!saved) {
                step.pattern = "anchored_card";
                step.builder = onsiteBuilder(step.content, "anchored_card");
            }
            if (step.pattern !== "modal")
                step.target = PREVIEW_TARGET;
            stepId = step.id;
        }
        if ("content" in definition && (widgetType === "anchored_card" || widgetType === "hotspot"))
            definition.target = PREVIEW_TARGET;
        sample = { definition, stepId };
        if (!saved)
            themePreviewSamples.set(sampleKey, sample);
    }
    const definition = structuredClone(sample.definition);
    const selected = applyReusableVisual(saved?.layout, visualTheme(template ?? null, component, { source: "site" }, tokens));
    const size = saved?.layout.visual?.size ?? (widgetType ? defaultWidgetSize(widgetType) : undefined);
    applyDesign(definition, { ...themedDesign(selected.tokens), ...(size && { size }) }, selected.state, template?.id);
    if (widgetType === "cursor_follow")
        preserveCursorFollowerLayout(definition);
    return { id: component, versionId: "theme-preview", kind, widgetType, definition, stepId: sample.stepId,
        templateName: template?.name, customDefault: Boolean(saved) };
}
async function serializeExperience(db, row) {
    const versions = await db.select().from(experienceVersions).where(eq(experienceVersions.experienceId, row.id)).orderBy(desc(experienceVersions.versionNumber));
    const draft = versions.find((version) => version.state === "draft") ?? null;
    const published = versions.find((version) => version.id === row.publishedVersionId) ?? null;
    return {
        ...row,
        ...(isPendingGuideCapture(draft?.definition) ? { guidedCapturePending: true } : {}),
        launchSetupCompletedAt: row.launchSetupCompletedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        draftVersion: draft ? { ...draft, definition: draft.definition, createdAt: draft.createdAt.toISOString(), publishedAt: null } : null,
        publishedVersion: published ? { ...published, definition: published.definition, createdAt: published.createdAt.toISOString(), publishedAt: published.publishedAt?.toISOString() ?? null } : null,
    };
}
function hasDismissAction(definition) {
    if (!("content" in definition))
        return false;
    if (definition.content.primaryAction?.type === "dismiss" || definition.content.secondaryAction?.type === "dismiss")
        return true;
    const projectData = definition.builder?.projectData;
    const movcues = projectData && typeof projectData === "object" ? projectData.movcues : null;
    const bindings = movcues && typeof movcues === "object" ? movcues.actionBindings : null;
    return Boolean(bindings && typeof bindings === "object" && Object.values(bindings).some(action => Boolean(action && typeof action === "object" && action.type === "dismiss")));
}
function validatePublishRequirements(kind, widgetType, definition) {
    if (kind === "guide") {
        if (!("steps" in definition) || definition.steps.some((step) => guideStepRequiresTarget(step) && !step.target))
            return "target_required";
    }
    else if ((widgetType === "anchored_card" || widgetType === "hotspot") && (!("content" in definition) || !definition.target)) {
        return "target_required";
    }
    else if (widgetType !== "survey" && "content" in definition && definition.behavior.backdrop) {
        const behavior = definition.behavior;
        const hasRuntimeExit = behavior.dismissible && (behavior.showCloseButton !== false || behavior.closeOnBackdrop === true);
        const hasTimedExit = typeof behavior.autoDismissMs === "number" && behavior.autoDismissMs > 0;
        if (!hasRuntimeExit && !hasTimedExit && !hasDismissAction(definition))
            return "blocking_widget_no_exit";
    }
    return null;
}
export function registerExperienceRoutes(app, db, aiProvider) {
    const analyticsRangeSchema = z.object({ since: z.coerce.date().optional(), until: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) });
    const responseQuerySchema = analyticsRangeSchema.extend({
        status: z.enum(["submitted", "abandoned", "started"]).optional(),
        identityType: z.enum(["identified", "anonymous"]).optional(),
        versionId: z.string().min(1).max(100).optional(), questionId: z.string().min(1).max(200).optional(), answer: z.string().max(2000).optional(),
        ratingMin: z.coerce.number().optional(), ratingMax: z.coerce.number().optional(), npsCategory: z.enum(["promoter", "passive", "detractor"]).optional(),
    });
    const range = (value) => { const until = value.until ?? new Date(); return { since: value.since ?? new Date(until.getTime() - 30 * 86_400_000), until }; };
    app.get("/orgs/:orgId/sites/:siteId/experience-analytics", { preHandler: [authenticate, requireOrgRole(db, "VIEWER")] }, async (request, reply) => {
        const { siteId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const parsed = analyticsRangeSchema.safeParse(request.query);
        if (!parsed.success)
            return reply.code(400).send({ error: "invalid_query", details: parsed.error.flatten() });
        return listExperienceAnalytics(db, site.id, range(parsed.data));
    });
    app.get("/orgs/:orgId/sites/:siteId/experiences/:experienceId/analytics", { preHandler: [authenticate, requireOrgRole(db, "VIEWER")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const parsed = analyticsRangeSchema.safeParse(request.query);
        if (!parsed.success)
            return reply.code(400).send({ error: "invalid_query", details: parsed.error.flatten() });
        const result = await getExperienceAnalytics(db, site.id, experienceId, range(parsed.data));
        return result ? reply.send(result) : reply.code(404).send({ error: "experience_not_found" });
    });
    app.get("/orgs/:orgId/sites/:siteId/experiences/:experienceId/responses", { preHandler: [authenticate, requireOrgRole(db, "VIEWER")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const parsed = responseQuerySchema.safeParse(request.query);
        if (!parsed.success)
            return reply.code(400).send({ error: "invalid_query", details: parsed.error.flatten() });
        const result = await listSurveyResponses(db, site.id, experienceId, range(parsed.data), parsed.data.limit, parsed.data.offset, parsed.data);
        return result ? reply.send(result) : reply.code(404).send({ error: "survey_not_found" });
    });
    app.get("/orgs/:orgId/sites/:siteId/experiences", { preHandler: [authenticate, requireOrgRole(db, "VIEWER")] }, async (request, reply) => {
        const { siteId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const { kind, widgetType } = request.query;
        if (kind && kind !== "guide" && kind !== "widget" && kind !== "checklist")
            return reply.code(400).send({ error: "invalid_kind" });
        if (widgetType && !SUPPORTED_WIDGET_TYPES.includes(widgetType))
            return reply.code(400).send({ error: "invalid_widget_type" });
        if (widgetType && kind !== "widget")
            return reply.code(400).send({ error: "widget_type_requires_widget_kind" });
        const rows = await db.select().from(experiences).where(eq(experiences.siteId, site.id)).orderBy(desc(experiences.updatedAt));
        const filtered = rows.filter((row) => (!kind || row.kind === kind) && (!widgetType || row.widgetType === widgetType));
        return reply.send({ experiences: await Promise.all(filtered.map((row) => serializeExperience(db, row))) });
    });
    app.get("/orgs/:orgId/sites/:siteId/experience-templates", { preHandler: [authenticate, requireOrgRole(db, "VIEWER")] }, async (request, reply) => {
        const { siteId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const query = z.object({ kind: z.enum(["guide", "widget", "checklist"]), widgetType: z.enum(SUPPORTED_WIDGET_TYPES).nullable().optional() }).safeParse(request.query);
        if (!query.success || (query.data.kind === "widget") !== Boolean(query.data.widgetType))
            return reply.code(400).send({ error: "invalid_query" });
        const [[theme], savedLayouts, savedThemes] = await Promise.all([
            db.select({ activeTokens: siteThemes.activeTokens }).from(siteThemes).where(eq(siteThemes.siteId, site.id)).limit(1),
            db.select().from(siteExperienceTemplates).where(eq(siteExperienceTemplates.siteId, site.id)).orderBy(desc(siteExperienceTemplates.createdAt)),
            db.select({ id: siteStylePresets.id, name: siteStylePresets.name }).from(siteStylePresets).where(eq(siteStylePresets.siteId, site.id)).orderBy(desc(siteStylePresets.updatedAt)),
        ]);
        const siteTheme = theme?.activeTokens;
        const templates = query.data.widgetType === "geo_agent" ? [] : [
            ...templatesFor(query.data.kind, query.data.widgetType),
            ...savedLayouts.filter(template => matchesLayout(template.layout, query.data.kind, query.data.widgetType)).map(savedTemplateSummary),
        ];
        return reply.send({ templates, presets: ["minimal", "modern", "soft", "dark"], savedThemes, hasSiteTheme: Boolean(siteTheme), ...(query.data.kind === "guide" && env.GUIDE_CAPTURE_ENABLED ? { guidedCaptureEnabled: true } : {}), ...(siteTheme ? { siteThemeColors: [siteTheme.colors.surface, siteTheme.colors.text, siteTheme.colors.primary] } : {}) });
    });
    app.get("/orgs/:orgId/sites/:siteId/saved-experience-templates", { preHandler: [authenticate, requireOrgRole(db, "VIEWER")] }, async (request, reply) => {
        const { siteId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const layouts = await db.select().from(siteExperienceTemplates).where(eq(siteExperienceTemplates.siteId, site.id)).orderBy(desc(siteExperienceTemplates.createdAt));
        return reply.send({ templates: layouts.map(savedTemplateSummary) });
    });
    app.put("/orgs/:orgId/sites/:siteId/saved-experience-templates/:templateId/default", {
        preHandler: [authenticate, requireOrgRole(db, "ADMIN")],
    }, async (request, reply) => {
        const { siteId, templateId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const input = z.object({ enabled: z.boolean() }).strict().safeParse(request.body);
        if (!input.success)
            return reply.code(400).send({ error: "invalid_body" });
        const updated = await runEntitlementTransaction(db, async (tx) => {
            const target = and(eq(siteExperienceTemplates.siteId, site.id), eq(siteExperienceTemplates.id, templateId));
            const [template] = await tx.select().from(siteExperienceTemplates).where(target).limit(1);
            if (!template)
                return;
            const component = layoutComponent(template.layout);
            if (input.data.enabled) {
                await tx.update(siteExperienceTemplates).set({ defaultComponent: null }).where(and(eq(siteExperienceTemplates.siteId, site.id), eq(siteExperienceTemplates.defaultComponent, component)));
            }
            await tx.update(siteExperienceTemplates).set({ defaultComponent: input.data.enabled ? component : null }).where(target);
            return tx.select().from(siteExperienceTemplates).where(eq(siteExperienceTemplates.siteId, site.id)).orderBy(desc(siteExperienceTemplates.createdAt));
        });
        return updated ? reply.send({ templates: updated.map(savedTemplateSummary) }) : reply.code(404).send({ error: "template_not_found" });
    });
    app.delete("/orgs/:orgId/sites/:siteId/saved-experience-templates/:templateId", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, templateId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const [removed] = await db.delete(siteExperienceTemplates).where(and(eq(siteExperienceTemplates.siteId, site.id), eq(siteExperienceTemplates.id, templateId))).returning({ id: siteExperienceTemplates.id });
        return removed ? reply.code(204).send() : reply.code(404).send({ error: "template_not_found" });
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences/:experienceId/save-template", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const row = await loadExperience(db, site.id, experienceId);
        if (!row)
            return reply.code(404).send({ error: "experience_not_found" });
        if (row.builderMode !== "onsite")
            return reply.code(409).send({ error: "template_unsupported", message: "Only structured on-site designs can be saved as templates." });
        const input = z.object({ name: z.string().trim().min(1).max(80), versionId: z.string().min(1).max(100), revision: z.number().int().positive(), retainCopy: z.boolean().optional(), stepId: z.string().min(1).max(64).optional() }).strict().safeParse(request.body);
        if (!input.success)
            return reply.code(400).send({ error: "invalid_body" });
        const [version] = await db.select().from(experienceVersions).where(and(eq(experienceVersions.experienceId, row.id), eq(experienceVersions.id, input.data.versionId))).limit(1);
        if (!version || version.revision !== input.data.revision)
            return reply.code(409).send({ error: "draft_conflict", message: "Reload the latest design before saving a template." });
        if (isPendingGuideCapture(version.definition))
            return reply.code(409).send({ error: "guide_capture_pending" });
        const definition = definitionSchemaFor(row.kind, row.widgetType).safeParse(version.definition);
        if (!definition.success)
            return reply.code(409).send({ error: "template_unsupported" });
        let layout;
        try {
            layout = captureExperienceLayout(definition.data, row.widgetType, input.data);
        }
        catch (error) {
            return reply.code(409).send({ error: "template_unsupported", message: error instanceof Error ? error.message : "This design cannot be templated." });
        }
        if (Buffer.byteLength(JSON.stringify(layout)) > 250_000)
            return reply.code(409).send({ error: "template_too_large", message: "This layout exceeds the template size limit." });
        const template = await runEntitlementTransaction(db, async (tx) => {
            const existing = await tx.select({ id: siteExperienceTemplates.id }).from(siteExperienceTemplates).where(eq(siteExperienceTemplates.siteId, site.id)).limit(50);
            if (existing.length >= 50)
                return null;
            const [saved] = await tx.insert(siteExperienceTemplates).values({ id: `layout-${crypto.randomUUID().replaceAll("-", "")}`, siteId: site.id, name: input.data.name, layout }).onConflictDoNothing().returning();
            return saved;
        });
        if (template === null)
            return reply.code(409).send({ error: "template_limit" });
        if (!template)
            return reply.code(409).send({ error: "template_name_exists" });
        return reply.code(201).send({ template: savedTemplateSummary(template) });
    });
    app.post("/orgs/:orgId/sites/:siteId/theme-previews", { preHandler: [authenticate, requireOrgRole(db, "VIEWER")] }, async (request, reply) => {
        const { siteId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const parsed = siteThemeTokensSchema.safeParse(request.body);
        if (!parsed.success)
            return reply.code(400).send({ error: "invalid_theme_tokens" });
        const defaults = await db.select().from(siteExperienceTemplates).where(and(eq(siteExperienceTemplates.siteId, site.id), isNotNull(siteExperienceTemplates.defaultComponent)));
        const byComponent = new Map(defaults.map(template => [template.defaultComponent, template]));
        return reply.send({
            previews: THEME_COMPONENTS.map(component => themePreview(component, parsed.data, byComponent.get(component))),
            templates: EXPERIENCE_TEMPLATES,
        });
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const parsed = createExperienceSchema.safeParse(request.body);
        if (!parsed.success)
            return reply.code(400).send({ error: "invalid_body", details: parsed.error.flatten() });
        const geo = parsed.data.widgetType === "geo_agent";
        if (parsed.data.guideCreation && !env.GUIDE_CAPTURE_ENABLED)
            return reply.code(409).send({ error: "guide_capture_disabled" });
        if (!geo && await experienceNameExists(db, site.id, parsed.data.name))
            return reply.code(409).send({ error: "experience_name_exists", message: "An experience with this name already exists." });
        let page = null;
        if (parsed.data.buildPageId) {
            [page] = await db.select().from(pageDefinitions).where(eq(pageDefinitions.id, parsed.data.buildPageId)).limit(1);
            if (!page || page.siteId !== site.id)
                return reply.code(400).send({ error: "invalid_build_page" });
        }
        const visualType = parsed.data.widgetType === "geo_agent" ? null : parsed.data.widgetType ?? null;
        const buildUrl = geo || parsed.data.kind === "checklist" && parsed.data.builderMode !== "onsite" ? null : parsed.data.buildUrl ?? (page ? deriveBuildUrl(site.domain, page.rules) : null);
        if (!geo && ((buildUrl && !urlBelongsToSite(buildUrl, site.domain)) || (!buildUrl && visualType !== "survey" && (parsed.data.kind !== "checklist" || parsed.data.builderMode === "onsite"))))
            return reply.code(400).send({ error: "build_url_outside_site_domain" });
        const initialPageRules = parsed.data.useBuildPageAsTarget
            ? page
                ? page.rules
                : parsed.data.guideCreation ? captureBuildPageRules(new URL(buildUrl))
                    : [{ id: "build_page", kind: "include", operator: "equals", value: new URL(buildUrl).pathname }]
            : [];
        const [storedTheme] = await db.select({ activeTokens: siteThemes.activeTokens }).from(siteThemes).where(eq(siteThemes.siteId, site.id)).limit(1);
        const component = visualType ?? (parsed.data.kind === "checklist" ? "checklist" : "guide");
        const activeTheme = storedTheme?.activeTokens ? authoringThemeSnapshot(storedTheme.activeTokens, component) : undefined;
        const theme = parsed.data.theme;
        let savedStyle;
        if (theme?.source === "saved") {
            const [style] = await db.select().from(siteStylePresets).where(and(eq(siteStylePresets.id, theme.presetId), eq(siteStylePresets.siteId, site.id))).limit(1);
            if (!style)
                return reply.code(404).send({ error: "style_preset_not_found" });
            savedStyle = { id: style.id, tokens: authoringThemeSnapshot(style.tokens, component) };
        }
        if (parsed.data.builderMode === "onsite" && !onsiteCompatible(parsed.data.kind, visualType))
            return reply.code(400).send({ error: "onsite_builder_unsupported" });
        const isLegacyChecklistPreset = parsed.data.kind === "checklist" && ["default", "minimal", "soft", "compact"].includes(parsed.data.template);
        const legacyPreset = isLegacyChecklistPreset ? parsed.data.template : "default";
        let definition = geo
            ? { geoAgent: geoAgentConfig.parse({ schemaVersion: 1, appearance: {}, guidancePresentation: { mode: "cursor_follow" } }),
                targeting: { ...targeting([]), frequency: { mode: "every_time" } } }
            : parsed.data.kind === "checklist" ? initialChecklistDefinition(legacyPreset, activeTheme) : initialDefinition(parsed.data.kind, visualType, initialPageRules, activeTheme, parsed.data.builderMode, parsed.data.guideCreation ? "modal" : parsed.data.guidePattern);
        let selectedTemplate = resolveTemplate(parsed.data.template, parsed.data.kind, visualType);
        let layout;
        if (SAVED_LAYOUT_ID.test(parsed.data.template)) {
            const [saved] = await db.select().from(siteExperienceTemplates).where(and(eq(siteExperienceTemplates.siteId, site.id), eq(siteExperienceTemplates.id, parsed.data.template))).limit(1);
            if (!saved || !matchesLayout(saved.layout, parsed.data.kind, visualType))
                return reply.code(404).send({ error: "template_not_found" });
            selectedTemplate = savedTemplateSummary(saved);
            layout = saved.layout;
        }
        const selectedTheme = applyReusableVisual(layout, visualTheme(selectedTemplate, component, theme?.source === "saved" ? undefined : theme, activeTheme, savedStyle));
        if ("geoAgent" in definition && (savedStyle || activeTheme) && selectedTheme.state.source !== "template") {
            const themeSnapshot = selectedTheme.tokens;
            definition.geoAgent = geoAgentConfig.parse({ ...definition.geoAgent, themeSnapshot,
                appearance: { ...definition.geoAgent.appearance, brandColor: /^#[0-9a-f]{6}$/i.test(themeSnapshot.colors.primary) ? themeSnapshot.colors.primary : definition.geoAgent.appearance.brandColor } });
        }
        if (parsed.data.builderMode === "onsite" || visualType === "survey") {
            if (layout)
                applyExperienceLayout(definition, layout);
            else if (!parsed.data.guideCreation)
                definition = instantiateTemplate(definition, parsed.data.kind, visualType, isLegacyChecklistPreset ? "blank" : parsed.data.template, selectedTheme.tokens);
            const size = layout?.visual?.size ?? (parsed.data.kind === "widget" ? defaultWidgetSize(visualType) : undefined);
            const design = { ...themedDesign(selectedTheme.tokens), ...(size && { size }) };
            applyDesign(definition, design, selectedTheme.state, selectedTemplate?.id);
            if (visualType === "cursor_follow")
                preserveCursorFollowerLayout(definition);
            if (parsed.data.kind === "checklist" && isChecklistDefinition(definition) && (parsed.data.template === "blank" || isLegacyChecklistPreset))
                applyOnsiteDocument(definition.builder, createOnsiteChecklistDocument(definition), "checklist", undefined, definition);
        }
        if (parsed.data.guideCreation && "steps" in definition)
            definition.steps[0].id = GUIDE_CAPTURE_PLACEHOLDER;
        let experience;
        try {
            experience = await runEntitlementTransaction(db, async (tx) => {
                await assertSubscriptionActive(tx, site.orgId);
                // The MVP creation policy leaves existing agents and their versions intact.
                if (geo) {
                    const [existing] = await tx.select({ id: experiences.id }).from(experiences).where(and(eq(experiences.siteId, site.id), eq(experiences.kind, "widget"), eq(experiences.widgetType, "geo_agent"))).limit(1);
                    if (existing)
                        throw new DraftWriteError(409, "geo_agent_exists");
                    if (await experienceNameExists(tx, site.id, parsed.data.name))
                        throw new DraftWriteError(409, "experience_name_exists");
                }
                const [created] = await tx.insert(experiences).values({ siteId: site.id, kind: parsed.data.kind, widgetType: parsed.data.kind === "widget" ? parsed.data.widgetType : null, builderMode: parsed.data.builderMode, name: parsed.data.name, buildPageId: page?.id ?? null, buildUrl: buildUrl ?? null, createdBy: request.user.id }).returning();
                await tx.insert(experienceVersions).values({ experienceId: created.id, versionNumber: 1, state: "draft", definition, createdBy: request.user.id });
                if (parsed.data.guideCreation)
                    await tx.insert(guideCaptureCheckpoints).values({ experienceId: created.id, checkpoint: { targets: [], mode: "select" }, recordingPurpose: parsed.data.guideCreation === "skill_demonstration" ? "skill_demonstration" : "guide" });
                return created;
            });
        }
        catch (error) {
            if (error instanceof DraftWriteError)
                return reply.code(error.status).send({
                    error: error.message,
                    ...(error.message === "experience_name_exists" ? { message: "An experience with this name already exists." } : {}),
                });
            return sendEntitlementError(reply, error);
        }
        return reply.code(201).send(await serializeExperience(db, experience));
    });
    app.get("/orgs/:orgId/sites/:siteId/experiences/:experienceId", { preHandler: [authenticate, requireOrgRole(db, "VIEWER")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const row = await loadExperience(db, site.id, experienceId);
        if (!row)
            return reply.code(404).send({ error: "experience_not_found" });
        return reply.send(await serializeExperience(db, row));
    });
    app.patch("/orgs/:orgId/sites/:siteId/experiences/:experienceId", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const row = await loadExperience(db, site.id, experienceId);
        if (!row)
            return reply.code(404).send({ error: "experience_not_found" });
        if (request.body && typeof request.body === "object" && "builderMode" in request.body)
            return reply.code(409).send({ error: "builder_mode_locked" });
        const parsed = updateDraftSchema.safeParse(request.body);
        if (!parsed.success)
            return reply.code(400).send({ error: "invalid_body", details: parsed.error.flatten() });
        if (parsed.data.name && await experienceNameExists(db, site.id, parsed.data.name, row.id))
            return reply.code(409).send({ error: "experience_name_exists", message: "An experience with this name already exists." });
        const versions = await db.select().from(experienceVersions).where(eq(experienceVersions.experienceId, row.id)).orderBy(desc(experienceVersions.versionNumber));
        const draft = versions.find((version) => version.state === "draft");
        if (!draft)
            return reply.code(409).send({ error: "draft_not_found" });
        if (parsed.data.definition !== undefined || parsed.data.settings !== undefined || parsed.data.composition !== undefined) {
            const stored = draft.definition;
            const structuredSurvey = "survey" in stored && stored.survey?.presentation === "structured";
            if (parsed.data.definition !== undefined && row.builderMode !== "grapesjs" && row.builderMode !== "geo_agent" && !structuredSurvey)
                return reply.code(409).send({ error: "builder_mode_mismatch" });
            if (parsed.data.composition !== undefined && (row.builderMode !== "onsite" || structuredSurvey || isPendingGuideCapture(stored))) {
                return reply.code(409).send({ error: "builder_mode_mismatch" });
            }
            if (draft.revision !== parsed.data.revision)
                return reply.code(409).send({ error: "draft_conflict", currentRevision: draft.revision });
            let candidate = parsed.data.settings
                ? { ...draft.definition, targeting: parsed.data.settings.targeting }
                : parsed.data.composition ?? parsed.data.definition;
            if (parsed.data.settings?.flow) {
                if (row.builderMode !== "onsite")
                    return reply.code(409).send({ error: "builder_mode_mismatch" });
                try {
                    candidate = applyFlowSettings(candidate, parsed.data.settings.flow);
                }
                catch (error) {
                    if (error instanceof DraftWriteError)
                        return reply.code(error.status).send({ error: error.message });
                    throw error;
                }
            }
            const definition = definitionSchemaFor(row.kind, row.widgetType).safeParse(candidate);
            if (!definition.success)
                return reply.code(400).send({ error: "invalid_definition", details: { ...definition.error.flatten(), issues: definition.error.issues } });
            if (row.kind === "widget" && row.widgetType && row.widgetType !== "geo_agent" && !widgetSizeIsValid(row.widgetType, definition.data))
                return reply.code(400).send({ error: "invalid_widget_size" });
            try {
                await saveExperienceDraft(db, site, row, draft, definition.data, parsed.data.revision);
            }
            catch (error) {
                if (error instanceof DraftWriteError)
                    return reply.code(error.status).send({ error: error.message });
                return sendEntitlementError(reply, error);
            }
        }
        const [updated] = await db.update(experiences).set({ ...(parsed.data.name ? { name: parsed.data.name } : {}), updatedAt: new Date() }).where(eq(experiences.id, row.id)).returning();
        return reply.send(await serializeExperience(db, updated));
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences/:experienceId/flow-ai/chat", {
        preHandler: [authenticate, requireOrgRole(db, "ADMIN")],
        config: { rateLimit: { max: 12, timeWindow: "1 minute" } },
    }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        const row = site && await loadExperience(db, site.id, experienceId);
        if (!site || !row)
            return reply.code(404).send({ error: "experience_not_found" });
        return handleEditorAiChat(request, reply, db, aiProvider, site, row, request.user.id, "flow");
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences/:experienceId/survey-proposal", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        const experience = site && await loadExperience(db, site.id, experienceId);
        if (!site || experience?.widgetType !== "survey")
            return reply.code(404).send({ error: "survey_not_found" });
        const input = z.object({ revision: z.number().int().nonnegative(), prompt: z.string().trim().min(1).max(4000) }).strict().safeParse(request.body);
        if (!input.success)
            return reply.code(400).send({ error: "invalid_body" });
        const [draft] = await db.select().from(experienceVersions).where(and(eq(experienceVersions.experienceId, experience.id), eq(experienceVersions.state, "draft"))).limit(1);
        if (!draft || draft.revision !== input.data.revision)
            return reply.code(409).send({ error: "draft_conflict" });
        const definition = definitionSchemaFor("widget", "survey").safeParse(draft.definition);
        if (!definition.success || !("survey" in definition.data) || definition.data.survey?.presentation !== "structured")
            return reply.code(409).send({ error: "structured_survey_required" });
        if (!aiProvider)
            return reply.code(503).send({ error: "ai_disabled", message: "Survey AI is unavailable." });
        try {
            await assertSubscriptionActive(db, site.orgId);
        }
        catch (error) {
            return sendEntitlementError(reply, error);
        }
        const dayStart = new Date();
        dayStart.setUTCHours(0, 0, 0, 0);
        const [usage] = await db.select({ tokens: sql `coalesce(sum(${aiProviderUsage.totalTokens}), 0)` }).from(aiProviderUsage)
            .where(and(eq(aiProviderUsage.orgId, site.orgId), gte(aiProviderUsage.createdAt, dayStart)));
        if (Number(usage.tokens) >= env.AI_DAILY_TOKEN_LIMIT)
            return reply.code(429).send({ error: "ai_daily_limit", message: "This workspace reached its daily AI usage limit." });
        try {
            const metered = {
                name: aiProvider.name, model: aiProvider.model,
                async generate(input) {
                    const result = await aiProvider.generate(input);
                    await db.insert(aiProviderUsage).values({ orgId: site.orgId, siteId: site.id, userId: request.user.id,
                        provider: result.provider, model: result.model, ...result.usage });
                    return result;
                },
            };
            const survey = await generateSurveyProposal(metered, definition.data.survey, input.data.prompt, AbortSignal.timeout(30_000));
            const [latest] = await db.select({ revision: experienceVersions.revision, state: experienceVersions.state }).from(experienceVersions).where(eq(experienceVersions.id, draft.id)).limit(1);
            if (latest?.state !== "draft" || latest.revision !== draft.revision)
                return reply.code(409).send({ error: "draft_conflict" });
            return reply.send({ survey });
        }
        catch (error) {
            request.log.warn({ error: error instanceof Error ? error.name : "UnknownError" }, "Structured survey proposal failed");
            return reply.code(422).send({ error: "survey_proposal_failed", message: "The survey proposal could not be validated. Try again with a more focused request." });
        }
    });
    app.delete("/orgs/:orgId/sites/:siteId/experiences/:experienceId", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const row = await loadExperience(db, site.id, experienceId);
        if (!row)
            return reply.code(404).send({ error: "experience_not_found" });
        await db.delete(experiences).where(eq(experiences.id, row.id));
        return reply.code(204).send();
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences/:experienceId/launch-setup/complete", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const row = await loadExperience(db, site.id, experienceId);
        if (!row)
            return reply.code(404).send({ error: "experience_not_found" });
        if (row.launchSetupCompletedAt)
            return reply.send(await serializeExperience(db, row));
        const [updated] = await db.update(experiences).set({ launchSetupCompletedAt: new Date(), updatedAt: new Date() }).where(eq(experiences.id, row.id)).returning();
        return reply.send(await serializeExperience(db, updated));
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences/:experienceId/publish", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const row = await loadExperience(db, site.id, experienceId);
        if (!row)
            return reply.code(404).send({ error: "experience_not_found" });
        const versions = await db.select().from(experienceVersions).where(eq(experienceVersions.experienceId, row.id)).orderBy(desc(experienceVersions.versionNumber));
        const draft = versions.find((version) => version.state === "draft");
        if (!draft)
            return reply.code(409).send({ error: "draft_not_found" });
        const review = z.object({ draftVersionId: z.string().min(1), revision: z.number().int().positive(), skill: skillRegistration.optional() }).strict().safeParse(request.body);
        if (!review.success)
            return reply.code(400).send({ error: "reviewed_revision_required" });
        if (review.data.skill && row.kind !== "guide")
            return reply.code(400).send({ error: "skill_requires_guide" });
        if (review.data.draftVersionId !== draft.id || review.data.revision !== draft.revision)
            return reply.code(409).send({ error: "reviewed_draft_changed" });
        const checked = definitionSchemaFor(row.kind, row.widgetType).safeParse(draft.definition);
        if (!checked.success)
            return reply.code(400).send({ error: "invalid_definition", details: { ...checked.error.flatten(), issues: checked.error.issues } });
        if (row.kind === "widget" && row.widgetType && row.widgetType !== "geo_agent" && !widgetSizeIsValid(row.widgetType, checked.data))
            return reply.code(400).send({ error: "invalid_widget_size" });
        if ("steps" in checked.data) {
            const issues = guidePublishIssues(checked.data);
            if (issues.length)
                return reply.code(400).send({ error: issues.some(issue => issue.path.at(-1) === "target") ? "target_required" : "invalid_guide_step_configuration", message: issues.map(issue => issue.message).join(" "), details: { issues } });
        }
        const requirementError = validatePublishRequirements(row.kind, row.widgetType, checked.data);
        if (requirementError)
            return reply.code(400).send({ error: requirementError });
        const referenceError = await validateReferences(db, site.id, checked.data, true);
        if (referenceError)
            return reply.code(400).send({ error: referenceError });
        const now = new Date();
        let updated;
        try {
            updated = await runEntitlementTransaction(db, async (tx) => {
                await assertSubscriptionActive(tx, site.orgId, now);
                const previousVersion = row.publishedVersionId ? versions.find(version => version.id === row.publishedVersionId) : null;
                await assertNewDefinitionFeatures(tx, site.orgId, previousVersion?.definition, checked.data);
                const previousDefinition = previousVersion ? definitionSchemaFor(row.kind, row.widgetType).safeParse(previousVersion.definition) : null;
                const previousEndsAt = previousDefinition?.success ? previousDefinition.data.targeting.schedule?.endsAt : undefined;
                const alreadyReservesCapacity = row.status === "published" && Boolean(previousVersion && previousVersion.state === "published" && (!previousEndsAt || new Date(previousEndsAt) > now));
                if (!alreadyReservesCapacity)
                    await createEntitlementService(tx).assertCanPublishExperience({ orgId: site.orgId, siteId: site.id, resourceId: row.id });
                const [acknowledged] = await tx.update(experienceVersions).set({ state: "published", publishedAt: now }).where(and(eq(experienceVersions.id, review.data.draftVersionId), eq(experienceVersions.revision, review.data.revision), eq(experienceVersions.state, "draft"))).returning();
                if (!acknowledged)
                    throw new DraftWriteError(409, "reviewed_draft_changed");
                await tx.insert(experienceVersions).values({ experienceId: row.id, versionNumber: draft.versionNumber + 1, state: "draft", definition: checked.data, createdBy: request.user.id });
                const [published] = await tx.update(experiences).set({ status: "published", publishedVersionId: draft.id, updatedAt: now }).where(eq(experiences.id, row.id)).returning();
                if (review.data.skill && "steps" in checked.data) {
                    await registerSkill(tx, { orgId: site.orgId, siteId: site.id }, row.id, draft.id, review.data.skill, entryPathForGuide(checked.data, row.buildUrl));
                }
                return published;
            });
        }
        catch (error) {
            if (error instanceof DraftWriteError)
                return reply.code(error.status).send({ error: error.message });
            return sendEntitlementError(reply, error);
        }
        return reply.send(await serializeExperience(db, updated));
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences/:experienceId/pause", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const row = await loadExperience(db, site.id, experienceId);
        if (!row)
            return reply.code(404).send({ error: "experience_not_found" });
        const [updated] = await db.update(experiences).set({ status: "paused", updatedAt: new Date() }).where(eq(experiences.id, row.id)).returning();
        return reply.send(await serializeExperience(db, updated));
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences/:experienceId/editor-sessions", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const row = await loadExperience(db, site.id, experienceId);
        if (!row)
            return reply.code(404).send({ error: "experience_not_found" });
        if (row.widgetType === "geo_agent")
            return reply.code(400).send({ error: "geo_agent_uses_dashboard_editor" });
        if (row.kind === "checklist" && row.builderMode !== "onsite")
            return reply.code(400).send({ error: "checklist_live_editor_unsupported" });
        const requested = z.object({ revision: z.number().int().positive(), stepId: z.string().min(1).max(64).optional() }).strict().optional().safeParse(request.body ?? undefined);
        if (!requested.success)
            return reply.code(400).send({ error: "invalid_editor_context" });
        if (requested.data) {
            const [draft] = await db.select().from(experienceVersions).where(and(eq(experienceVersions.experienceId, row.id), eq(experienceVersions.state, "draft"))).limit(1);
            if (!draft || requested.data.revision !== draft.revision) {
                return reply.code(409).send({ error: "draft_conflict", message: "The draft changed before the Live Editor could open. Reload the latest version." });
            }
            if (requested.data.stepId) {
                const definition = draft.definition;
                const steps = "steps" in definition ? definition.steps : "survey" in definition ? definition.survey?.steps : undefined;
                if (!steps?.some(step => step.id === requested.data.stepId))
                    return reply.code(409).send({ error: "stale_editor_context" });
            }
        }
        const canvasUrl = row.buildUrl ?? (row.widgetType === "survey" && site.domain
            ? (/^https?:\/\//i.test(site.domain) ? site.domain : `https://${site.domain}`) : null);
        if (!canvasUrl || !urlBelongsToSite(canvasUrl, site.domain))
            return reply.code(400).send({ error: "invalid_build_url" });
        const rawToken = crypto.randomBytes(32).toString("base64url");
        const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
        const [capture] = row.kind === "guide" && row.builderMode === "onsite"
            ? await db.select().from(guideCaptureCheckpoints).where(eq(guideCaptureCheckpoints.experienceId, row.id)).limit(1)
            : [];
        if (capture && row.createdBy !== request.user.id)
            return reply.code(403).send({ error: "guide_capture_unavailable" });
        const sessionValues = { experienceId: row.id, siteId: site.id, dashboardUserId: request.user.id, tokenHash, allowedOrigin: new URL(canvasUrl).origin, expiresAt };
        const session = capture ? await runEntitlementTransaction(db, async (tx) => {
            const [created] = await tx.insert(experienceEditorSessions).values(sessionValues).returning();
            if (capture.recordingPurpose === "skill_demonstration") {
                const [current] = await tx.select().from(guideCaptureCheckpoints).where(eq(guideCaptureCheckpoints.experienceId, row.id)).limit(1);
                if (current?.editorSessionId)
                    await tx.update(experienceEditorSessions).set({ revokedAt: new Date() }).where(eq(experienceEditorSessions.id, current.editorSessionId));
            }
            await tx.update(guideCaptureCheckpoints).set({ editorSessionId: created.id, ...(capture.recordingPurpose === "skill_demonstration" ? { finished: false } : {}) }).where(eq(guideCaptureCheckpoints.experienceId, row.id));
            return created;
        }) : (await db.insert(experienceEditorSessions).values(sessionValues).returning())[0];
        const launch = new URL(canvasUrl);
        launch.searchParams.set("movcues_editor_token", rawToken);
        if (requested.data?.stepId)
            launch.searchParams.set("movcues_editor_step_id", requested.data.stepId);
        return reply.code(201).send({ sessionId: session.id, launchUrl: launch.toString(), expiresAt: expiresAt.toISOString() });
    });
    app.post("/orgs/:orgId/sites/:siteId/experiences/:experienceId/editor-sessions/:sessionId/revoke", { preHandler: [authenticate, requireOrgRole(db, "ADMIN")] }, async (request, reply) => {
        const { siteId, experienceId, sessionId } = request.params;
        const site = await loadSiteInOrg(db, siteId, request.membership.orgId);
        if (!site)
            return reply.code(404).send({ error: "site_not_found" });
        const experience = await loadExperience(db, site.id, experienceId);
        if (!experience)
            return reply.code(404).send({ error: "experience_not_found" });
        const [session] = await db.select().from(experienceEditorSessions).where(eq(experienceEditorSessions.id, sessionId)).limit(1);
        if (!session || session.experienceId !== experience.id)
            return reply.code(404).send({ error: "editor_session_not_found" });
        await db.update(experienceEditorSessions).set({ revokedAt: new Date() }).where(eq(experienceEditorSessions.id, session.id));
        return reply.code(204).send();
    });
}
//# sourceMappingURL=experiences.js.map