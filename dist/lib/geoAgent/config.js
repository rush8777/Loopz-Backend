import { componentTheme } from "../themes/types.js";
import { siteThemeTokensSchema } from "../themes/validation.js";
import { skillSelection } from "../skills/contracts.js";
import { createPublicKey } from "node:crypto";
import { z } from "zod";
const publicImage = z.url().max(2000).refine(value => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
}, "Use an HTTPS image URL");
export const geoAgentAppearance = z.object({
    name: z.string().trim().min(1).max(60).default("Geo Agent"),
    avatarUrl: publicImage.optional(),
    brandColor: z.string().regex(/^#[0-9a-f]{6}$/i).default("#2563eb"),
    theme: z.enum(["light", "dark", "system"]).default("system"),
    launcher: z.enum(["icon", "label"]).default("icon"),
    launcherLabel: z.string().trim().min(1).max(35).default("Ask Geo"),
    position: z.enum(["bottom-left", "bottom-right"]).default("bottom-right"),
    welcome: z.string().trim().min(1).max(500).default("Hi! How can I help?"),
    placeholder: z.string().trim().min(1).max(80).default("Ask a question…"),
    presentation: z.enum(["dock", "side", "both"]).transform(value => value === "both" ? "dock" : value).optional(),
    dock: z.object({ preset: z.enum(["dark", "glass", "light", "gradient"]), width: z.number().int().min(320).max(620), radius: z.number().int().min(10).max(30), offset: z.number().int().min(8).max(80), showResources: z.boolean() }).strict().optional(),
    suggestions: z.array(z.string().trim().min(1).max(120)).max(5).default([]),
}).strict();
const guidancePresentation = z.object({
    mode: z.enum(["highlight", "cursor_follow", "anchored"]),
    cursorVersionId: z.string().min(1).max(64).optional(),
    cursorVersionRevision: z.number().int().positive().optional(),
    autoScroll: z.boolean().default(true),
    outline: z.boolean().default(true),
    backdrop: z.object({
        enabled: z.boolean().default(false),
        opacity: z.number().min(0).max(0.75).default(0.4),
    }).strict().default({ enabled: false, opacity: 0.4 }),
}).strict();
export const geoAgentConfig = z.object({
    schemaVersion: z.literal(1),
    appearance: geoAgentAppearance,
    enabled: z.boolean().default(true),
    showLauncher: z.boolean().default(true),
    persistence: z.enum(["page", "tab"]).default("tab"),
    themeSnapshot: siteThemeTokensSchema.optional(),
    themeName: z.string().trim().min(1).max(80).optional(),
    guidance: z.object({
        enabled: z.boolean().default(false),
        collapseOnStart: z.boolean().default(true),
        reopenOnEnd: z.boolean().default(true),
    }).strict().optional(),
    guidancePresentation: guidancePresentation.optional(),
    skillIds: skillSelection.optional(),
    sourceIds: z.array(z.string().min(1).max(64)).max(30).default([]).transform(ids => [...new Set(ids)]),
    instructions: z.string().trim().max(1500).default(""),
    fallback: z.string().trim().min(1).max(350).default("I couldn’t find an answer in the available help content."),
    identityPublicKey: z.string().trim().max(512).refine(value => {
        if (!value.startsWith("-----BEGIN PUBLIC KEY-----"))
            return false;
        try {
            return createPublicKey(value).asymmetricKeyType === "ed25519";
        }
        catch {
            return false;
        }
    }, "Enter an Ed25519 public key").optional(),
}).strict();
export function deliveryConfig(config, guidanceCursor) {
    return {
        schemaVersion: config.schemaVersion,
        appearance: config.appearance,
        persistence: config.persistence,
        ...(config.themeSnapshot && { theme: componentTheme(config.themeSnapshot, "geo_agent") }),
        ...(config.guidance && (config.guidance.enabled || config.guidancePresentation) && { guidance: config.guidance }),
        ...(config.guidancePresentation && { guidancePresentation: {
                mode: config.guidancePresentation.mode, autoScroll: config.guidancePresentation.autoScroll,
                outline: config.guidancePresentation.outline, backdrop: config.guidancePresentation.backdrop,
            } }),
        ...(config.guidancePresentation?.mode === "cursor_follow" && guidanceCursor && { guidanceCursor }),
    };
}
//# sourceMappingURL=config.js.map