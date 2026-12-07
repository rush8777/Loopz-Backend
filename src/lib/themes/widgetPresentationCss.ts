import postcss, { type Node } from "postcss";

// Keep this boundary synchronized with the SDK's reusable theme validation.
const themePaint = /^(?:background(?:-color|-image|-position|-size|-repeat)?|color|border(?:-(?:top|bottom|left|right|color|width|style|radius))?|border-(?:top|bottom)-(?:left|right)-radius|box-shadow|text-shadow|outline(?:-color|-width|-style|-offset)?|accent-color|backdrop-filter)$/;
const themeType = /^(?:font(?:-family|-size|-weight|-style)?|line-height|letter-spacing|text-(?:align|transform|decoration|wrap|underline-offset)|white-space|overflow-wrap)$/;
const themeLayout = /^(?:display|box-sizing|gap|row-gap|column-gap|padding(?:-(?:inline|block|left|right|top|bottom))?|margin(?:-(?:inline|block|left|right|top|bottom))?|grid-template-(?:columns|rows|areas)|grid-(?:column|row|area|auto-columns|auto-rows)|(?:align|justify|place)-(?:items|content|self)|flex(?:-direction|-wrap|-grow|-shrink|-basis)?|min-(?:width|height)|max-width|width|aspect-ratio)$/;

export interface DesignDiagnostic {
  code: string;
  stage: "json" | "schema" | "scope" | "css" | "html" | "requirements" | "preview";
  message: string;
  widget?: string;
  path?: string;
  selector?: string;
  property?: string;
  value?: string;
  line?: number;
  column?: number;
  element?: string;
}

export const widgetCssContract = {
  properties: [themePaint.source, themeType.source, themeLayout.source, "position: relative", "height: 1–240px (decorative pseudo-elements only)", 'content: "" (decoration only)'],
  limits: { characters: 5000, declarations: 100, maxLayoutNumber: 960 },
  media: ["(min-width: Npx)", "(max-width: Npx)", "(prefers-reduced-motion: reduce)"],
};

const selectorPattern = /^\.movcues-widget(?=$|[\s.:[>])(?:[\w\s.:[\]="'>-]|::(?:before|after))*$/;
const unsafeSelector = /:(?:host|has|not|is|where|slotted|part|visited)\b/i;
const unsafeValue = /[\\<@!{};]|\b(?:inherit|initial|unset|revert(?:-layer)?)\b|(?:url|image(?:-set)?|src|attr|element|paint|expression)\s*\(/i;

export function widgetCssDiagnostics(input: string): DesignDiagnostic[] {
  const issues: DesignDiagnostic[] = [];
  const add = (code: string, message: string, node?: Node, details: Partial<DesignDiagnostic> = {}) => {
    if (issues.length < 12) issues.push({ code, stage: "css", message, line: node?.source?.start?.line,
      column: node?.source?.start?.column, ...details });
  };
  if (input.length > widgetCssContract.limits.characters) {
    add("css_too_long", "Shorten the stylesheet to 5,000 characters.");
    return issues;
  }
  let sheet: postcss.Root;
  try { sheet = postcss.parse(input); }
  catch (error) {
    const location = error as { line?: number; column?: number };
    add("invalid_css", "Return a syntactically complete stylesheet.", undefined, { line: location.line, column: location.column });
    return issues;
  }
  let count = 0;
  sheet.walk(node => {
    if (node.type === "comment") return;
    if (node.type === "atrule") {
      if (node.name !== "media" || !node.nodes || node.parent?.type !== "root" ||
        !/^\(\s*(?:(?:min|max)-width:\s*\d{2,4}px|prefers-reduced-motion:\s*reduce)\s*\)$/.test(node.params)) {
        add("unsupported_at_rule", "Use only a top-level width or reduced-motion media query.", node);
      }
      return;
    }
    if (node.type === "rule") {
      if (!["root", "atrule"].includes(node.parent?.type ?? "") || node.selectors.some(value =>
        !selectorPattern.test(value.trim()) || unsafeSelector.test(value))) {
        add("invalid_selector", "Start every selector with .movcues-widget and use the supplied class or data hooks.", node,
          { selector: node.selector.slice(0, 140) });
      }
      return;
    }
    if (node.type !== "decl") return;
    const property = node.prop;
    const value = node.value.trim();
    const selector = node.parent?.type === "rule" ? node.parent.selector : "";
    const details = { property: property.slice(0, 60), value: value.slice(0, 120), selector: selector.slice(0, 140) };
    if (++count > widgetCssContract.limits.declarations) {
      add("too_many_declarations", "Use at most 100 CSS declarations.", node);
      return;
    }
    if (!selector || !value || node.important || unsafeValue.test(value)) {
      add("unsafe_css_value", "Use plain local CSS values without external resources, overrides, or executable features.", node, details);
      return;
    }
    if (property === "content" && selector.split(",").every(value => /::(?:before|after)\s*$/.test(value)) && /^(?:""|'')$/.test(value)) return;
    if (property === "position" && value === "relative") return;
    if (property === "height" && /^\d{1,3}px$/.test(value) && parseFloat(value) > 0 && parseFloat(value) <= 240 &&
      selector.split(",").every(value => /::(?:before|after)\s*$/.test(value))) return;
    if (!themePaint.test(property) && !themeType.test(property) && !themeLayout.test(property)) {
      add("unsupported_css_property", "Use the supported typography, paint, grid or flex properties. Only relative positioning is available.", node, details);
      return;
    }
    if (property === "display" && !/^(?:block|inline-block|inline|flex|inline-flex|grid|inline-grid)$/.test(value) ||
      property === "font-size" && (value.match(/\d+(?:\.\d+)?px/g) ?? []).some(size => parseFloat(size) < 10) ||
      /^(?:font|line-height|flex)/.test(property) && /\b(?:0(?:[a-z%]+)?|reverse)\b/i.test(value) ||
      themeLayout.test(property) && (/(?:^|[^\w-])-\d|\b(?:calc|clamp|var)\s*\(|\d(?:vw|vh|dvh|svh|lvh)\b/i.test(value)
        || (value.match(/\d+(?:\.\d+)?/g) ?? []).some(number => Number(number) > widgetCssContract.limits.maxLayoutNumber))) {
      add("invalid_css_value", "Use bounded layout values and keep text and controls visible.", node, details);
    }
  });
  if (count === 0) add("empty_css", "Include at least one scoped CSS declaration.");
  return issues;
}
