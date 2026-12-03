import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { z } from "zod";
import { sourceCssErrors, validateSourceMarkup } from "../experiences/sourceMarkup.js";
import { themeCssIsSafe } from "./presentationCss.js";
import { THEME_COMPONENTS, type ThemeComponent, type ThemePresentation } from "./types.js";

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
} as const;
export const themeElementSchema = z.enum(Object.keys(themeElementSelectors) as [keyof typeof themeElementSelectors, ...(keyof typeof themeElementSelectors)[]]);

export function themeElementIsAvailable(component: ThemeComponent, element: keyof typeof themeElementSelectors): boolean {
  if (component === "survey") return element.startsWith("survey");
  if (component === "checklist") return element.startsWith("checklist");
  if (component === "geo_agent") return element.startsWith("geo");
  return ["heading", "description", "image", "primary", "secondary"].includes(element);
}

const native = ["survey", "checklist", "guide", "geo_agent"];
const slots = ["heading", "body", "image", "primary", "secondary"];
const attributes = new Set(["class", "data-movcues-content", "data-movcues-widget-type", "data-movcues-document-version", "aria-hidden"]);
const decorationTags = new Set(["div", "section", "header", "h1", "h2", "h3", "h4", "p", "span", "br", "hr"]);
type HtmlNode = DefaultTreeAdapterMap["node"];

export const presentationSchema = z.object({ version: z.literal(1), css: z.string().min(1).max(5000), html: z.string().min(1).max(2400).optional() }).strict();

export function presentationErrors(component: ThemeComponent, presentation: ThemePresentation): string[] {
  const errors = sourceCssErrors(presentation.css);
  if (!themeCssIsSafe(presentation.css)) errors.push("Use bounded, widget-local theme CSS and supported visual properties.");
  if (!presentation.html) return errors;
  if (native.includes(component)) return [...errors, "Use scoped CSS for this runtime-owned widget."];
  if (errors.length) return errors;
  errors.push(...validateSourceMarkup({ html: presentation.html, css: presentation.css, actionBindings: {} },
    { widgetType: component as Exclude<ThemeComponent, "checklist" | "guide" | "geo_agent">, guide: false }));
  const seen = new Set<string>();
  let count = 0;
  const visit = (node: HtmlNode, depth: number): void => {
    if ("value" in node && node.value.trim()) errors.push("Reusable designs cannot store sample content.");
    if ("tagName" in node) {
      const attrs = new Map(node.attrs.map(attr => [attr.name, attr.value]));
      if (++count > 32 || depth > 7 || !decorationTags.has(node.tagName) || node.attrs.some(attr => !attributes.has(attr.name))) {
        errors.push("Use bounded layout markup with no interactive elements or external resources.");
        return;
      }
      const slot = attrs.get("data-movcues-content");
      if (slot) {
        if (depth < 2 || !slots.includes(slot) || seen.has(slot) || node.childNodes.length ||
          attrs.has("aria-hidden") || !["div", "span"].includes(node.tagName)) errors.push("Use one empty div or span for each required slot.");
        seen.add(slot);
      }
      if (attrs.has("aria-hidden") && (attrs.get("aria-hidden") !== "true" || node.childNodes.length || slot || depth < 2)) errors.push("Only empty decoration elements can be hidden from assistive technology.");
    }
    if ("childNodes" in node) node.childNodes.forEach(child => visit(child, depth + 1));
  };
  visit(parseFragment(presentation.html), 0);
  if (slots.some(slot => !seen.has(slot))) errors.push("Keep all five presentation slots.");
  return [...new Set(errors)];
}

export const presentationsSchema = z.partialRecord(z.enum(THEME_COMPONENTS), presentationSchema).superRefine((designs, ctx) => {
  for (const component of THEME_COMPONENTS) {
    const presentation = designs[component];
    if (!presentation) continue;
    for (const message of presentationErrors(component, presentation)) ctx.addIssue({ code: "custom", path: [component], message });
  }
});

// Used only to detect whether an experience still has its original template markup and CSS.
export function defaultThemeLayoutKey(html: string, css: string): number {
  let key = 2166136261;
  const structure = html.replace(/>[^<]+</g, "><");
  for (const value of [structure, css]) for (let index = 0; index < value.length; index++) {
    key = Math.imul(key ^ value.charCodeAt(index), 16777619);
  }
  return key >>> 0;
}
