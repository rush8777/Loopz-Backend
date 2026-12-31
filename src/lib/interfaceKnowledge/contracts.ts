import { z } from "zod";

export const MAX_ELEMENTS = 160;
export const MAX_OBSERVATIONS = 32;
export const MAX_SCREEN_BYTES = 6000;
export const interfaceRoles = [
  "link", "navigation", "tab", "button", "menu", "menuitem", "combobox", "textbox",
  "form", "checkbox", "radio", "switch", "dialog", "heading", "table", "note", "option",
] as const;
export const interfaceRole = z.enum(interfaceRoles);
export const categories = ["Navigation", "Forms", "Controls", "Content", "Data displays"] as const;
const deniedText = /[@<>{}\[\]=\u0000-\u001f\u007f]|(?:https?|mailto|tel|javascript|data):|\b(?:bearer|token|api[ _-]?key|password|passcode|secret|credential|otp)\b|\d{4,}|(?:\+?\d[\s().-]*){7,}|[\p{L}\p{N}_-]{28,}/iu;
export const approvedText = (max: number, min = 1) => z.string().trim().min(min).max(max)
  .transform(text => text.normalize("NFKC").replace(/\s+/g, " "))
  .refine(text => text.length <= max && !deniedText.test(text));

const staticSegment = /^[a-z][a-z-]{0,29}$/i;
const parameterSegment = /^:[a-z][a-zA-Z]{0,23}$/;
const sensitiveSegment = /(?:^|-)(?:auth|token|password|otp|secret|credential|session)(?:-|$)/i;
const segments = (path: string) => path === "/" ? [] : path.slice(1).split("/");
const staticOrParameterRoute = (path: string) => path.startsWith("/") && segments(path).every(segment =>
  (staticSegment.test(segment) || parameterSegment.test(segment)) && !sensitiveSegment.test(segment.replace(/^:/, "")));
export const interfaceRoute = z.string().max(180).refine(staticOrParameterRoute);
// Only opt-in loopback callers may use local directory names and HTML files.
export const devInterfaceRoute = z.string().max(180).refine(path => {
  if (!path.startsWith("/")) return false;
  return segments(path).every((segment, index, all) => {
    const stem = index === all.length - 1 ? segment.replace(/\.html?$/i, "") : segment;
    return (parameterSegment.test(stem) || /^[a-z][a-z0-9_-]{0,29}$/i.test(stem))
      && !sensitiveSegment.test(stem.replace(/^:/, "").replace(/_/g, "-"));
  });
});

export function matchInterfaceRoute(pattern: string, pathname: string) {
  const actual = pathname.replace(/\/$/, "") || "/";
  if (!actual.startsWith("/") || actual.includes("//")) return false;
  const wanted = segments(pattern);
  const current = segments(actual);
  return wanted.length === current.length && wanted.every((part, i) => part.startsWith(":")
    ? /^[a-z\d][a-z\d_.~-]{0,79}$/i.test(current[i]) && current[i] !== "." && current[i] !== ".."
    : part === current[i]);
}

export function routeOverlaps(first: string, second: string) {
  const left = segments(first);
  const right = segments(second);
  return left.length === right.length && left.every((part, i) => part === right[i] || part.startsWith(":") || right[i].startsWith(":"));
}

export const staticLocator = z.string().max(58)
  .refine(value => /^(?:\[(?:data-(?:qa|testid|movcues-target)|id|name)="[a-z][a-z-]{0,29}"\]|(?:(?:nav|aside|main|header|footer|section|article|dialog) )?a\[href="(?:\.\/|\/)?[a-z][a-z-]{0,29}(?:\/[a-z][a-z-]{0,29})*\/?"\])$/i.test(value) && !deniedText.test(value.replace(/\[.*?="/, "").replace(/"\]$/, "")));
const recordId = z.string().min(1).max(80).regex(/^[\w-]+$/);
export const interfacePosition = z.enum(["top-left", "top-center", "top-right", "sidebar", "footer", "dialog", "center"]);
export const interfaceSemantics = z.object({
  basis: z.string().regex(/^[a-f0-9]{32}$/),
  goals: z.array(approvedText(64)).max(3),
  suggestedRisk: z.enum(["low", "moderate", "high", "critical", "unknown"]).optional(),
  evidence: z.object({
    kind: z.enum(["documentation", "interface", "destination", "walkthrough", "inferred", "observed"]),
    id: recordId,
  }).strict(),
}).strict();
export const interfaceElement = z.object({
  id: z.uuid(), role: interfaceRole, category: z.enum(categories), label: approvedText(100),
  description: approvedText(360, 0), readable: z.boolean(), selectors: z.array(staticLocator).max(3).default([]),
  container: z.enum(["nav", "main", "aside", "header", "footer", "form", "fieldset", "section"]).optional(),
  region: interfacePosition.optional(),
  parentLabel: approvedText(100).optional(),
  destination: interfaceRoute.refine(path => !path.includes(":")).optional(),
  lastObservedAt: z.iso.datetime().optional(),
  semantic: interfaceSemantics.optional(),
  descriptionEdited: z.literal(true).optional(),
}).strict();
const validLinkSelector = (element: { selectors: string[]; role: string; destination?: string }) =>
  !element.selectors.some(selector => selector.includes("a[href=")) || element.role === "link" && !!element.destination;
export const interfaceElementKey = ({ role, label, selectors }: Pick<InterfaceElement, "role" | "label" | "selectors">) =>
  [role, label.toLowerCase(), ...selectors].join("\n");
export const interfaceDefinition = z.object({
  schemaVersion: z.literal(1), description: approvedText(360, 0), mode: z.enum(["curated", "live"]),
  liveEnabled: z.boolean(), discoverEnabled: z.boolean().optional(), ordinaryDiscovery: z.boolean().optional(), audience: z.enum(["all", "verified"]),
  staleDays: z.number().int().min(1).max(365), skillIds: z.array(recordId).max(25),
  elements: z.array(interfaceElement.refine(validLinkSelector)).max(MAX_ELEMENTS),
}).strict().superRefine((definition, ctx) => {
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const element of definition.elements) {
    const key = interfaceElementKey(element);
    if (keys.has(key) || ids.has(element.id)) ctx.addIssue({ code: "custom", message: "duplicate_interface_element" });
    keys.add(key);
    ids.add(element.id);
  }
});
export type InterfaceDefinition = z.infer<typeof interfaceDefinition>;
export type InterfaceElement = z.infer<typeof interfaceElement>;

export const scanElements = z.object({
  version: z.number().int().positive(),
  publish: z.boolean().optional(), complete: z.boolean().optional(),
  pending: z.string().max(10000).optional(),
  elements: z.array(interfaceElement.omit({ id: true, readable: true, lastObservedAt: true, semantic: true, descriptionEdited: true }).refine(validLinkSelector)).max(MAX_ELEMENTS),
}).strict();

export const approvedStructure = z.enum(["navigation", "dialog", "menu", "form", "table"]);
// Discovery is limited to explicitly marked static controls and a unique safe locator.
export const discoveredControl = z.object({
  label: approvedText(64), role: z.enum(["button", "link", "tab", "menuitem", "combobox", "textbox", "checkbox", "radio", "switch", "option"]),
  selector: staticLocator.optional(), ordinary: z.literal(true).optional(), container: interfaceElement.shape.container, selected: z.boolean().optional(), expanded: z.boolean().optional(),
}).strict().refine(control => control.ordinary ? !control.selector : !!control.selector?.startsWith('[data-movcues-target="'));
export const observationInput = z.object({
  schemaVersion: z.literal(1), ticket: z.uuid(), revision: z.uuid(), page: interfaceRoute,
  capturedAt: z.number().int().positive(),
  discovered: z.array(discoveredControl).max(12).optional(),
  complete: z.literal(false).optional(),
  structure: z.array(approvedStructure).max(5).optional(),
  elements: z.array(z.object({
    id: z.string().regex(/^[a-f0-9]{32}$/), position: interfacePosition.optional(), enabled: z.boolean().optional(), expanded: z.boolean().optional(), selected: z.boolean().optional(), required: z.boolean().optional(), valueMatched: z.boolean().optional(),
  }).strict()).max(MAX_OBSERVATIONS),
}).strict();
export type InterfaceObservation = z.infer<typeof observationInput>;
