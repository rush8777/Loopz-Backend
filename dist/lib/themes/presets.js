const shadow = (y, blur, color) => ({ x: 0, y, blur, spread: 0, color });
const sans = "Inter, ui-sans-serif, system-ui, sans-serif";
const serif = "Georgia, Times New Roman, serif";
const compactComponents = {
    anchored_card: { headingFontSize: 20, bodyFontSize: 14, spacing: 12 },
    checklist: { headingFontSize: 21, bodyFontSize: 13, spacing: 20 },
    guide: { headingFontSize: 22, bodyFontSize: 14, spacing: 16 },
    slideout: { headingFontSize: 26, spacing: 22 },
    banner: { headingFontSize: 15, bodyFontSize: 12, spacing: 8 },
    toast: { headingFontSize: 18, bodyFontSize: 13, spacing: 16 },
    hotspot: { headingFontSize: 21, bodyFontSize: 14, spacing: 16 },
    cursor_follow: { headingFontSize: 18, bodyFontSize: 13, spacing: 14 },
};
export const VISUAL_PRESETS = {
    minimal: {
        version: 2,
        colors: { background: "#fcf8f3", surface: "#f2e7dd", text: "#30212a", mutedText: "#6c515f", primary: "#7a3549", primaryForeground: "#ffffff", border: "#e5d5cc" },
        typography: { bodyFontFamily: sans, headingFontFamily: serif, bodyFontSize: 15, headingFontSize: 32, bodyFontWeight: 400, headingFontWeight: 600, bodyLineHeight: 1.55, headingLineHeight: 1.12 },
        radii: { sm: 3, md: 6, lg: 9 },
        shadows: { sm: shadow(4, 14, "rgba(67,36,44,.10)"), md: shadow(20, 50, "rgba(67,36,44,.21)") },
        spacing: 24,
        focusColor: "#7a3549",
        shared: {
            primaryButton: { minHeight: 42 }, secondaryButton: { background: "#f2e7dd", foreground: "#633443" },
            selection: { background: "#fffaf6", foreground: "#573b49", minHeight: 40 },
        },
        components: { ...compactComponents, modal: { width: 600, spacing: 28 }, survey: { width: 560, spacing: 28 }, },
    },
    modern: {
        version: 2,
        surfaceFinish: "glass",
        colors: { background: "#f6faff", surface: "#e8f2ff", text: "#132246", mutedText: "#455978", primary: "#154ccf", primaryForeground: "#ffffff", border: "#c9dafa" },
        typography: { bodyFontFamily: sans, headingFontFamily: sans, bodyFontSize: 15, headingFontSize: 30, bodyFontWeight: 400, headingFontWeight: 750, bodyLineHeight: 1.55, headingLineHeight: 1.14 },
        radii: { sm: 8, md: 12, lg: 22 },
        shadows: { sm: shadow(6, 18, "rgba(30,76,153,.14)"), md: shadow(24, 62, "rgba(31,73,142,.25)") },
        spacing: 24,
        focusColor: "#154ccf",
        shared: {
            primaryButton: { minHeight: 42 }, secondaryButton: { background: "#e8f2ff", foreground: "#19439d" },
            input: { background: "#f7fbff", minHeight: 42 }, selection: { background: "#e8f2ff", foreground: "#173987", minHeight: 40 },
        },
        components: { ...compactComponents, modal: { width: 600, spacing: 28 }, survey: { width: 570, spacing: 28 }, },
    },
    soft: {
        version: 2,
        colors: { background: "#f0f6e9", surface: "#e1ecd9", text: "#1e382b", mutedText: "#466254", primary: "#2b634b", primaryForeground: "#ffffff", border: "#c9ddca" },
        typography: { bodyFontFamily: sans, headingFontFamily: serif, bodyFontSize: 15, headingFontSize: 31, bodyFontWeight: 400, headingFontWeight: 700, bodyLineHeight: 1.6, headingLineHeight: 1.14 },
        radii: { sm: 9, md: 16, lg: 26 },
        shadows: { sm: shadow(5, 14, "rgba(35,72,54,.10)"), md: shadow(18, 48, "rgba(35,72,54,.22)") },
        spacing: 24,
        focusColor: "#2b634b",
        shared: {
            primaryButton: { minHeight: 42 }, secondaryButton: { background: "#dcead7", foreground: "#24543e" },
            input: { background: "#f8fbf5" }, selection: { background: "#e1ecd9", foreground: "#23513a", minHeight: 40 },
        },
        components: { ...compactComponents, modal: { width: 600, spacing: 28 }, survey: { width: 560, spacing: 28 }, },
    },
    dark: {
        version: 2,
        colors: { background: "#171b23", surface: "#252b38", text: "#f8f1e6", mutedText: "#b9bece", primary: "#f5bd68", primaryForeground: "#2d1b10", border: "#3b4456" },
        typography: { bodyFontFamily: sans, headingFontFamily: sans, bodyFontSize: 15, headingFontSize: 30, bodyFontWeight: 400, headingFontWeight: 730, bodyLineHeight: 1.55, headingLineHeight: 1.15 },
        radii: { sm: 5, md: 9, lg: 15 },
        shadows: { sm: shadow(6, 16, "rgba(9,11,18,.40)"), md: shadow(24, 60, "rgba(9,11,18,.56)") },
        spacing: 24,
        focusColor: "#f5bd68",
        shared: {
            primaryButton: { minHeight: 42 }, secondaryButton: { background: "#252b38", foreground: "#f9d6a5" },
            input: { background: "#212633" }, selection: { background: "#252b38", foreground: "#f8f1e6", minHeight: 40 },
            validation: { foreground: "#fda4af" },
        },
        components: { ...compactComponents, modal: { width: 600, spacing: 28 }, survey: { width: 560, spacing: 28 }, },
    },
};
export function presetTokens(id) { return structuredClone(VISUAL_PRESETS[id]); }
//# sourceMappingURL=presets.js.map