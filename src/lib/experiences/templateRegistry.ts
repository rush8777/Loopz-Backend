import type { WidgetType } from "./types.js";
import { VISUAL_PRESETS } from "../themes/presets.js";
import type { ThemeComponent, VisualPresetId } from "../themes/types.js";
export type { VisualPresetId } from "../themes/types.js";

export type ExperienceTemplateCategory = "widget" | "guide" | "survey" | "checklist";

export const SAVED_LAYOUT_ID = /^layout-[a-f0-9]{32}$/;

export interface ExperienceTemplateSummary {
  id: string;
  version: 1;
  category: ExperienceTemplateCategory;
  widgetType?: WidgetType;
  name: string;
  description: string;
  accent: string;
  surface: string;
  preset: VisualPresetId;
  defaultComponent?: ThemeComponent;
}

/** Bundled and deliberately data-only. Definitions are instantiated by the
 * authoritative experience factory so templates cannot bypass validation. */
const templates = [
  { id: "widget-welcome-modal", version: 1, category: "widget", widgetType: "modal", name: "Welcome modal", description: "A warm welcome with a clear first action.", preset: "modern" },
  { id: "widget-feature-announcement", version: 1, category: "widget", widgetType: "modal", name: "Feature announcement", description: "A polished launch card for an important update.", preset: "soft" },
  { id: "widget-upgrade-slideout", version: 1, category: "widget", widgetType: "slideout", name: "Upgrade or promotion", description: "A focused slideout for plans, trials, and offers.", preset: "modern" },
  { id: "widget-feature-tooltip", version: 1, category: "widget", widgetType: "anchored_card", name: "Contextual feature tooltip", description: "A compact explanation placed beside a product control.", preset: "minimal" },
  { id: "widget-notification-toast", version: 1, category: "widget", widgetType: "toast", name: "Compact notification", description: "A concise confirmation or status message.", preset: "minimal" },
  { id: "widget-announcement-banner", version: 1, category: "widget", widgetType: "banner", name: "Announcement banner", description: "A short update across the page.", preset: "modern" },
  { id: "widget-feature-hotspot", version: 1, category: "widget", widgetType: "hotspot", name: "Feature hotspot", description: "Point out an element with an expandable hint.", preset: "modern" },
  { id: "widget-cursor-hint", version: 1, category: "widget", widgetType: "cursor_follow", name: "Cursor hint", description: "Keep a short instruction close to the cursor.", preset: "minimal" },
  { id: "guide-new-user-onboarding", version: 1, category: "guide", name: "New-user onboarding", description: "A welcoming three-step path to the first success.", preset: "modern" },
  { id: "guide-feature-discovery", version: 1, category: "guide", name: "Feature discovery", description: "Introduce a useful feature in context.", preset: "soft" },
  { id: "guide-product-tour", version: 1, category: "guide", name: "Multi-step product tour", description: "A structured tour across key product areas.", preset: "modern" },
  { id: "survey-csat", version: 1, category: "survey", widgetType: "survey", name: "Customer satisfaction", description: "Measure satisfaction and collect an optional explanation.", preset: "minimal" },
  { id: "survey-nps", version: 1, category: "survey", widgetType: "survey", name: "NPS feedback", description: "Capture recommendation score and the reason behind it.", preset: "modern" },
  { id: "survey-feature-feedback", version: 1, category: "survey", widgetType: "survey", name: "Feature feedback", description: "Learn usefulness, preference, and improvement ideas.", preset: "soft" },
  { id: "checklist-getting-started", version: 1, category: "checklist", name: "Getting started", description: "Guide new users through their first meaningful actions.", preset: "modern" },
  { id: "checklist-account-setup", version: 1, category: "checklist", name: "Account setup", description: "Help teams finish profile, security, and collaboration setup.", preset: "soft" },
  { id: "checklist-product-activation", version: 1, category: "checklist", name: "Product activation", description: "Move users from setup to a completed core workflow.", preset: "minimal" },
] as const satisfies ReadonlyArray<Omit<ExperienceTemplateSummary, "accent" | "surface">>;

export const EXPERIENCE_TEMPLATES: readonly ExperienceTemplateSummary[] = templates.map(template => {
  const { primary: accent, surface } = VISUAL_PRESETS[template.preset].colors;
  return { ...template, accent, surface };
});

export function templatesFor(kind: "guide" | "widget" | "checklist", widgetType?: WidgetType | null): ExperienceTemplateSummary[] {
  const category: ExperienceTemplateCategory = kind === "widget" && widgetType === "survey" ? "survey" : kind;
  return EXPERIENCE_TEMPLATES.filter(template => template.category === category && (category !== "widget" || template.widgetType === widgetType));
}

export function resolveTemplate(id: string, kind: "guide" | "widget" | "checklist", widgetType?: WidgetType | null): ExperienceTemplateSummary | null {
  return templatesFor(kind, widgetType).find(template => template.id === id) ?? null;
}
