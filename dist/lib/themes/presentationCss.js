// Keep this boundary synchronized with the SDK's reusable theme validation.
const themePaint = /^(?:background(?:-color|-image|-position|-size|-repeat)?|color|border(?:-(?:top|bottom|left|right|color|width|style|radius))?|border-(?:top|bottom)-(?:left|right)-radius|box-shadow|text-shadow|outline(?:-color|-width|-style|-offset)?|accent-color|backdrop-filter)$/;
const themeType = /^(?:font(?:-family|-size|-weight|-style)?|line-height|letter-spacing|text-(?:align|transform|decoration|wrap)|white-space|overflow-wrap)$/;
const themeLayout = /^(?:display|box-sizing|gap|row-gap|column-gap|padding(?:-(?:inline|block|left|right|top|bottom))?|margin(?:-(?:inline|block|left|right|top|bottom))?|grid-template-(?:columns|rows|areas)|grid-(?:column|row|area|auto-columns|auto-rows)|(?:align|justify|place)-(?:items|content|self)|flex(?:-direction|-wrap|-grow|-shrink|-basis)?|min-(?:width|height)|max-width|width|aspect-ratio)$/;
export function themeCssIsSafe(input) {
    // Restrict declarations before any sheet can reach the host application.
    if (input.length > 5000 || /[\\<@]|\/\*|!\s*important|(?:url|image(?:-set)?|src|attr|element|paint|expression)\s*\(/i.test(input.replace(/@media\s*(?=\()/g, "")))
        return false;
    const media = /@media\s*\(\s*(?:(?:min|max)-width:\s*\d{2,4}px|prefers-reduced-motion:\s*reduce)\s*\)\s*\{/g;
    const css = input.replace(media, "\n");
    if (css.includes("@"))
        return false;
    // A media wrapper contributes a closing brace. No other text may remain outside a parsed rule.
    const rule = /([^{}]+)\{([^{}]*)\}/g;
    if (css.replace(rule, "").replace(/}/g, "").trim())
        return false;
    let count = 0;
    let match;
    while ((match = rule.exec(css)) !== null) {
        const [, selectors, body] = match;
        const selectorList = selectors.trim().split(",");
        if (selectorList.some(selector => !/^\.movcues-widget(?=$|[\s.:[>])(?:[\w\s.:[\]="'>-]|::(?:before|after))*$/.test(selector.trim())
            || /:(?:host|has|not|is|where|slotted|part|visited)\b/i.test(selector)))
            return false;
        for (const declaration of body.split(";")) {
            if (!declaration.trim())
                continue;
            const match = /^\s*([a-z-]+)\s*:\s*([^;]+?)\s*$/.exec(declaration);
            if (!match || ++count > 100)
                return false;
            const [, property, value] = match;
            if (/[!{}@]|\b(?:inherit|initial|unset|revert(?:-layer)?)\b/i.test(value))
                return false;
            if (property === "content" && selectorList.every(selector => /::(?:before|after)\s*$/.test(selector)) && /^(?:""|'')$/.test(value))
                continue;
            if (!themePaint.test(property) && !themeType.test(property) && !themeLayout.test(property))
                return false;
            if (property === "display" && !/^(?:block|inline-block|inline|flex|inline-flex|grid|inline-grid)$/.test(value))
                return false;
            if (property === "font-size" && (value.match(/\d+(?:\.\d+)?px/g) ?? []).some(size => parseFloat(size) < 10))
                return false;
            if (/^(?:font|line-height|flex)/.test(property) && /\b(?:0(?:[a-z%]+)?|reverse)\b/i.test(value))
                return false;
            if (themeLayout.test(property) && (/(?:^|[^\w-])-\d|\b(?:calc|clamp|var)\s*\(|\d(?:vw|vh|dvh|svh|lvh)\b/i.test(value)
                || (value.match(/\d+(?:\.\d+)?/g) ?? []).some(number => Number(number) > 960)))
                return false;
        }
    }
    return count > 0;
}
//# sourceMappingURL=presentationCss.js.map