import { parseFragment } from "parse5";
import { z } from "zod";
import { validateSourceMarkup } from "../experiences/sourceMarkup.js";
import { sourceEditingCssErrors } from "../experiences/sourceStyles.js";
import { widgetCssDiagnostics } from "./widgetPresentationCss.js";
import { THEME_COMPONENTS } from "./types.js";
export const themeElementSelectors = {
    heading: '[data-movcues-content="heading"]',
    description: '[data-movcues-content="body"]',
    image: 'img',
    primary: '.movcues-button--primary',
    secondary: '.movcues-button--secondary',
    surveyHeading: '.survey-heading h2',
    surveyOptions: '.movcues-survey-option',
    surveyInput: '.movcues-survey-input',
    surveyProgress: '[data-movcues-survey-progress-bar]',
    surveyNavigation: '[data-movcues-survey-action]',
    checklistTitle: '[data-movcues-checklist-role="title"]',
    checklistProgress: '.movcues-checklist-progress-track',
    checklistItems: '.movcues-checklist__item',
    geoMessages: '.messages',
    geoComposer: 'form',
    geoSuggestion: '.suggestions button',
};
export const themeElementSchema = z.enum(Object.keys(themeElementSelectors));
export function themeElementIsAvailable(component, element) {
    if (component === "survey")
        return element.startsWith("survey");
    if (component === "checklist")
        return element.startsWith("checklist");
    if (component === "geo_agent")
        return element.startsWith("geo");
    return ["heading", "description", "image", "primary", "secondary"].includes(element);
}
const native = ["survey", "checklist", "guide", "geo_agent"];
const slots = ["heading", "body", "image", "primary", "secondary"];
const attributes = new Set(["class", "data-movcues-content", "data-movcues-widget-type", "data-movcues-document-version", "aria-hidden"]);
const decorationTags = new Set(["div", "section", "header", "h1", "h2", "h3", "h4", "p", "span", "br", "hr"]);
export const presentationSchema = z.object({ version: z.literal(1), css: z.string().min(1).max(5000), html: z.string().min(1).max(2400).optional() }).strict();
export const themeMarkupContract = { slots, htmlLimit: 2400, maxElements: 32, maxDepth: 7, cssOnly: native };
export function presentationDiagnostics(component, presentation, newProposal = false) {
    const issues = widgetCssDiagnostics(presentation.css);
    const add = (code, message, details = {}) => {
        if (issues.length < 20 && !issues.some(item => item.code === code && item.message === message)) {
            issues.push({ code, message, stage: "html", ...details });
        }
    };
    const html = presentation.html;
    if (html && native.includes(component))
        add("native_markup", "Use scoped CSS only for this runtime-owned widget.");
    else if (html && html.length > themeMarkupContract.htmlLimit)
        add("html_too_long", "Shorten layout markup to 2,400 characters.");
    else if (html) {
        if (newProposal)
            for (const message of sourceEditingCssErrors(presentation.css)) {
                if (issues.length < 20)
                    issues.push({ code: "unsupported_editing_css", stage: "css", message });
            }
        for (const message of validateSourceMarkup({ html, css: "", actionBindings: {} }, { widgetType: component, guide: false })) {
            add("invalid_markup", message);
        }
        const seen = new Set();
        let count = 0;
        const visit = (node, depth) => {
            const line = node.sourceCodeLocation?.startLine;
            if ("value" in node && node.value.trim())
                add("sample_content", "Remove sample content from reusable layouts.", { line });
            if ("tagName" in node) {
                const attrs = new Map(node.attrs.map(attr => [attr.name, attr.value]));
                if (++count > themeMarkupContract.maxElements || depth > themeMarkupContract.maxDepth ||
                    !decorationTags.has(node.tagName) || node.attrs.some(attr => !attributes.has(attr.name))) {
                    add("unsupported_markup", "Use bounded layout markup without controls, scripts, or external resources.", { line, element: node.tagName.slice(0, 60) });
                    return;
                }
                if (newProposal && depth === 1 && !["div", "section", "header"].includes(node.tagName))
                    add("invalid_editable_root", "Use a div, section or header as the editable widget root.", { line });
                if (newProposal && depth === themeMarkupContract.maxDepth && attrs.has("data-movcues-content"))
                    add("slot_too_deep", "Move the slot one level closer to the widget root so its content can be edited.", { line });
                if (newProposal && depth === 1 && attrs.get("data-movcues-document-version") !== "1")
                    add("invalid_markup_version", 'Set the root data-movcues-document-version to "1".', { line });
                const slot = attrs.get("data-movcues-content");
                if (slot) {
                    if (depth < 2 || !slots.includes(slot) || seen.has(slot) || node.childNodes.length ||
                        attrs.has("aria-hidden") || !["div", "span"].includes(node.tagName))
                        add("invalid_slot", "Use one empty div or span for each required slot.", { line });
                    seen.add(slot);
                }
                if (attrs.has("aria-hidden") && (attrs.get("aria-hidden") !== "true" || node.childNodes.length || slot || depth < 2)) {
                    add("invalid_decoration", "Reserve aria-hidden for empty decorative elements.", { line });
                }
            }
            if ("childNodes" in node)
                node.childNodes.forEach(child => visit(child, depth + 1));
        };
        visit(parseFragment(html, { sourceCodeLocationInfo: true }), 0);
        for (const slot of slots)
            if (!seen.has(slot))
                add("missing_slot", `Add the empty ${slot} slot.`, { path: `html.${slot}` });
    }
    return issues.map(issue => ({ ...issue, widget: component }));
}
export function presentationErrors(component, presentation) {
    return presentationDiagnostics(component, presentation).map(issue => issue.message);
}
export const presentationsSchema = z.partialRecord(z.enum(THEME_COMPONENTS), presentationSchema).superRefine((designs, ctx) => {
    for (const component of THEME_COMPONENTS) {
        const presentation = designs[component];
        if (!presentation)
            continue;
        for (const message of presentationErrors(component, presentation))
            ctx.addIssue({ code: "custom", path: [component], message });
    }
});
// Used only to detect whether an experience still has its original template markup and CSS.
export function defaultThemeLayoutKey(html, css) {
    let key = 2166136261;
    const structure = html.replace(/>[^<]+</g, "><");
    for (const value of [structure, css])
        for (let index = 0; index < value.length; index++) {
            key = Math.imul(key ^ value.charCodeAt(index), 16777619);
        }
    return key >>> 0;
}
export const widgetStyleSchema = presentationSchema.omit({ html: true });
export function widgetStyleDiagnostics(css, ids) {
    const issues = widgetCssDiagnostics(css);
    if (issues.length || !ids)
        return issues;
    for (const match of css.matchAll(/\[data-movcues-(?:node|block)-id\s*=\s*["']?([\w-]+)["']?\s*\]/g)) {
        if (!ids.has(match[1]))
            issues.push({
                code: "unknown_design_hook", stage: "scope", message: `Use an existing cell or block identifier instead of "${match[1]}".`,
            });
        if (issues.length === 12)
            break;
    }
    return issues;
}
//# sourceMappingURL=widgetPresentation.js.map