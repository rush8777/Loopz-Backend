import { and, eq } from "drizzle-orm";
import { env } from "../../config.js";
import type { DbExecutor } from "../../db/client.js";
import { agentSkills, interfacePages } from "../../db/schema.js";
import type { InterfaceElement } from "../interfaceKnowledge/contracts.js";
import { currentInterfacePage, pageScope, pageStatus } from "../interfaceKnowledge/registry.js";
import type { KnowledgeScope } from "../knowledge/retrieval.js";
import { enrichActionBatch, hasRestrictedActionWording } from "../knowledge/actionSemantics.js";
import { descriptionBasis } from "../interfaceKnowledge/semantics.js";
import type { AiProvider, AiGenerateResult } from "../ai/providers/types.js";
import type { NaturalLanguageSkill } from "./contracts.js";

export type ExecutionSkill = { id: string; revision: string; policy?: true };
export type ExecutionScope = NaturalLanguageSkill["scope"][number];
export const executionEnabled = (siteId: string) => env.GEO_EXECUTION_ENABLED && env.GEO_EXECUTION_SITE_IDS.includes(siteId);

export const reviewKey = (rule: ExecutionScope) => rule.page + "\0" + rule.targetId;
const reviewText = (target: InterfaceElement) => `Control: ${target.label} (${target.role}). ${target.description}`;
const needsSemanticReview = (target: InterfaceElement) => hasRestrictedActionWording([target.label, target.description].join(" "));
type ExecutionReviews = Map<string, NonNullable<ExecutionScope["semanticReview"]>>;

export const needsVisitorValue = (rule: ExecutionScope) => !!rule.valuePolicy?.startsWith("visitor_");
export function validVisitorValue(rule: ExecutionScope, value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 160 || /[\u0000-\u001f\u007f<>]/.test(value)) return false;
  switch (rule.valuePolicy) {
    case "visitor_text": return true;
    case "visitor_number": return /^-?\d{1,12}(?:\.\d{1,8})?$/.test(value) && Number.isFinite(Number(value));
    case "visitor_choice": return rule.allowedValues.includes(value);
    case "visitor_checkbox": return value === "true" || value === "false";
    default: return false;
  }
}
export function executionValuePolicyReady(rule: ExecutionScope) {
  switch (rule.valuePolicy) {
    case "visitor_text": case "visitor_number": return rule.operation === "type" && !rule.allowedValues.length;
    case "visitor_choice": return rule.operation === "select" && rule.allowedValues.length > 0 && new Set(rule.allowedValues).size === rule.allowedValues.length;
    case "visitor_checkbox": return rule.operation === "select" && !rule.allowedValues.length;
    case "checkbox_state": return !rule.inputName && rule.operation === "select" && rule.allowedValues.length === 1 && ["true", "false"].includes(rule.allowedValues[0]);
    default: return !rule.inputName && (["type", "select"].includes(rule.operation) ? rule.allowedValues.length === 1 : !rule.allowedValues.length);
  }
}
export function executionInputsBound(draft: NaturalLanguageSkill) {
  const normalize = (value: string) => value.trim().toLowerCase();
  return draft.requiredInputs.every(name => draft.scope.some(rule => needsVisitorValue(rule) && executionValuePolicyReady(rule) &&
    !!rule.inputName && normalize(rule.inputName) === normalize(name)));
}

function compatibleOperation(rule: ExecutionScope, target: InterfaceElement) {
  if (rule.operation === "navigate") return target.role === "link" && !!target.destination;
  if (rule.operation === "type") return target.role === "textbox";
  if (rule.operation === "select") {
    if (rule.valuePolicy === "visitor_checkbox" || rule.valuePolicy === "checkbox_state") return target.role === "checkbox";
    if (rule.valuePolicy === "visitor_choice") return ["combobox", "option", "radio"].includes(target.role);
    return ["combobox", "option", "radio", "checkbox"].includes(target.role);
  }
  return ["button", "tab", "menuitem", "combobox"].includes(target.role);
}

function reviewableOperation(rule: ExecutionScope, target: InterfaceElement) {
  // Clicking a restricted control is outside this pilot. A reviewed link or local
  // input may describe a consequential product entity while only preparing it.
  return rule.operation !== "click" && compatibleOperation(rule, target) &&
    !/^(?:submit|confirm|create|authorize|approve|delete|remove|archive|charge|refund|pay|publish|send|share|save|disable|enable|cancel|grant|revoke|reset|erase)\b/i.test(target.label.trim()) &&
    !/\b(?:submits?|authorizes?|approves?|deletes?|charges?|refunds?|publishes?|sends?|grants?|revokes?|erases?)\b/i.test(target.description);
}

/** Proposal eligibility shares the runtime's deterministic restrictions, but does
 * not grant permission before administrator and publication review. */
export function executionProposalStatus(rule: ExecutionScope, target: InterfaceElement) {
  if (!target.readable || !target.selectors.length || !compatibleOperation(rule, target)) return "unavailable";
  if (!needsSemanticReview(target)) return "proposed";
  return reviewableOperation(rule, target) ? "semantic_review_required" : "unavailable";
}

export function eligibleExecutionTarget(rule: ExecutionScope, target: InterfaceElement) {
  if (!rule.reviewed) return false;
  const status = executionProposalStatus(rule, target);
  return status === "proposed" || status === "semantic_review_required" &&
    rule.semanticReview?.basis === descriptionBasis(target) && reviewText(target).includes(rule.semanticReview.quote);
}

async function loadExecutionTarget(db: DbExecutor, scope: KnowledgeScope, rule: ExecutionScope) {
  const [row] = await db.select({ launchUrl: interfacePages.launchUrl }).from(interfacePages)
    .where(and(pageScope(scope), eq(interfacePages.route, rule.page))).limit(1);
  if (!row) return;
  const url = new URL(rule.page, row.launchUrl);
  const page = await currentInterfacePage(db, scope, url, true);
  const target = page?.active.elements.find(item => item.id === rule.targetId);
  if (!page?.active.liveEnabled || pageStatus(page) !== "ready" || !target) return;
  if (rule.operation === "navigate" && (!target.destination ||
    !(await currentInterfacePage(db, scope, new URL(target.destination, url), true))?.active.liveEnabled)) return;
  return { page, target };
}

/** Classify ambiguous wording once, against the current approved interface, before
 * the publication transaction. The transaction rechecks every proof and revision. */
export async function prepareExecutionReviews(db: DbExecutor, scope: KnowledgeScope, draft: NaturalLanguageSkill, provider: AiProvider | null,
  reserve: () => Promise<((usage: AiGenerateResult["usage"]) => Promise<void>) | undefined>) {
  if (draft.metadata.preconditions.length || !executionInputsBound(draft)) return new Map<string, NonNullable<ExecutionScope["semanticReview"]>>();
  return prepareExecutionControlReviews(db, scope, draft.scope, provider, reserve);
}

export async function prepareExecutionControlReviews(db: DbExecutor, scope: KnowledgeScope, rules: ExecutionScope[], provider: AiProvider | null,
  reserve: () => Promise<((usage: AiGenerateResult["usage"]) => Promise<void>) | undefined>) {
  const reviews: ExecutionReviews = new Map();
  if (!provider || !executionEnabled(scope.siteId)) return reviews;
  const candidates = [];
  for (const rule of rules) {
    const found = rule.reviewed && await loadExecutionTarget(db, scope, rule);
    if (found && needsSemanticReview(found.target) && reviewableOperation(rule, found.target)) candidates.push({ rule, target: found.target });
  }
  const signal = AbortSignal.timeout(18_000);
  for (let i = 0; i < candidates.length; i += 4) {
    const batch = candidates.slice(i, i + 4);
    try {
      const settle = await reserve();
      if (!settle) break;
      const result = await enrichActionBatch(provider, batch.map(({ target, rule }) => ({ heading: `Reviewed ${rule.operation} interaction`, content: reviewText(target) })), signal, true);
      await settle(result.usage);
      for (let index = 0; index < batch.length; index++) {
        const { rule, target } = batch[index];
        const actions = result.rows[index]?.actions.filter(action => action.roles.includes(target.role as typeof action.roles[number]) &&
          action.names.some(name => name.kind === "documented" && name.label.toLowerCase() === target.label.toLowerCase()));
        if (actions?.length === 1 && actions[0].risk === "low" && actions[0].status === "unconditional" && !actions[0].preconditions.trim()) {
          reviews.set(reviewKey(rule), { basis: descriptionBasis(target), quote: actions[0].quote });
        }
      }
    } catch { /* Missing or uncertain semantic proof remains ineligible. */ }
  }
  return reviews;
}

export async function reviewExecutionScope(db: DbExecutor, scope: KnowledgeScope, draft: NaturalLanguageSkill, reviews: ExecutionReviews = new Map()) {
  if (!executionEnabled(scope.siteId) || !draft.scope.length || draft.metadata.preconditions.length || !executionInputsBound(draft)) return;
  const seen = new Set<string>();
  const approved: ExecutionScope[] = [];
  for (const rule of draft.scope) {
    const key = reviewKey(rule);
    if (seen.has(key) || !executionValuePolicyReady(rule)) return;
    seen.add(key);
    const found = await loadExecutionTarget(db, scope, rule);
    if (!found || rule.interfaceRevision && rule.interfaceRevision !== found.page.revision) return;
    // Never trust a classification provided in the editable draft.
    const checked = { ...rule, semanticReview: reviews.get(key), interfaceRevision: found.page.revision };
    if (!eligibleExecutionTarget(checked, found.target)) return;
    approved.push(checked);
  }
  return { ...draft, scope: approved };
}

export async function currentExecutionSkill(db: DbExecutor, scope: KnowledgeScope, selected: string[] | undefined, skill: ExecutionSkill) {
  if (skill.policy || !executionEnabled(scope.siteId) || !selected?.includes(skill.id)) return;
  const [row] = await db.select({ workflow: agentSkills.workflow }).from(agentSkills)
    .where(and(eq(agentSkills.orgId, scope.orgId), eq(agentSkills.siteId, scope.siteId), eq(agentSkills.id, skill.id),
      eq(agentSkills.revision, skill.revision), eq(agentSkills.enabled, true), eq(agentSkills.indexState, "ready"))).limit(1);
  return row?.workflow?.mode === "execute" ? row.workflow : undefined;
}

export function operationFor(workflow: NaturalLanguageSkill, page: { route: string; revision: string }, target: InterfaceElement) {
  const rule = workflow.scope.find(rule => rule.page === page.route && rule.targetId === target.id && rule.interfaceRevision === page.revision);
  return rule && executionValuePolicyReady(rule) && eligibleExecutionTarget(rule, target) ? rule : undefined;
}

/** Extract only explicit, uniquely named visitor assignments. Never infer a
 * value from the model's workflow instruction or a previous demonstration. */
export function explicitVisitorValue(rule: ExecutionScope, request: string, name: string, otherNames: string[] = [], otherChoices: string[] = [], soleNumeric = false): string | undefined {
  if (!needsVisitorValue(rule) || !name.trim() || request.length > 4000 ||
    /\b(?:or|maybe|perhaps|instead|unless|if|not|never|don't|do not|rather)\b/i.test(request)) return;
  if (request.includes("?") && !/^\s*(?:can|could|would) you\b[^?]*\?\s*$/i.test(request)) return;
  request = request.replace(/\?\s*$/, "");

  // A separate instruction to stop before a later action is not part of the input.
  if (rule.valuePolicy === "visitor_number") {
    request = request.replace(/(?:[.;,]\s*|\s+)(?:then\s+)?stop before [^,;.!?]+[.!]?$/i, "")
      .replace(/\s+for me[.!]?$/i, "");
  }
  const escape = (name: string) => name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const field = `(?<![\\p{L}\\p{N}_])(?:the\\s+)?${escape(name)}(?![\\p{L}\\p{N}_])`;
  // Bound an unquoted value to a clause; longer or unclear phrasing is clarified.
  const value = `(?:"([^"\\r\\n]{1,160})"|'([^'\\r\\n]{1,160})'|([\\p{L}\\p{N}_.+@-]+(?: +(?!and\\b|then\\b)[\\p{L}\\p{N}_.+@-]+){0,5}))`;
  const next = otherNames.filter(Boolean).map(escape).join("|");
  const end = `(?=\\s*(?:[,;.!]|$|\\band\\s+(?:set|enter|select|choose|check|uncheck)\\b${next ? `|\\band\\s+(?:${next})\\s*(?:[:=]|to\\b|as\\b)` : ""}))`;
  const assignments = [
    new RegExp(`${field}\\s*(?:[:=]|\\bto\\b|\\bas\\b)\\s*${value}${end}`, "giu"),
    new RegExp(`\\b(?:enter|select|choose|type)\\s+${value}\\s+(?:in|for|into)\\s+${field}${end}`, "giu"),
  ];
  const candidates = assignments.flatMap(pattern => [...request.matchAll(pattern)].map(match => match[1] ?? match[2] ?? match[3]?.replace(/\.$/, "")));
  if (rule.valuePolicy === "visitor_checkbox") {
    const actions = new RegExp(`\\b(check|uncheck)\\s+${field}${end}`, "giu");
    for (const match of request.matchAll(actions)) candidates.push(match[1].toLowerCase() === "check" ? "true" : "false");
  }
  if (rule.valuePolicy === "visitor_number") {
    // A named numeric field followed immediately by its value is an assignment.
    const adjacent = new RegExp(`${field}\\s+(?:of\\s+)?(-?\\d+(?:\\.\\d+)?)${end}`, "giu");
    for (const match of request.matchAll(adjacent)) candidates.push(match[1]);
    // A count directly attached to an approved choice can identify the sole
    // numeric field. Never infer a value from a bare number or a second count.
    if (!candidates.length && soleNumeric && otherChoices.length &&
        (request.match(/\d+(?:\.\d+)?/g) ?? []).length === 1) {
      for (const choice of otherChoices) {
        const count = new RegExp("(?<![\\p{L}\\p{N}_.+-])(\\d+)\\s+" + escape(choice) + "(?![\\p{L}\\p{N}_])", "iu");
        const matched = request.match(count);
        if (matched) candidates.push(matched[1]);
      }
    }
  }
  if (rule.valuePolicy === "visitor_choice") {
    // An explicitly named option can identify a single approved choice control.
    // Never infer a free-form value or choose between multiple matching options.
    const matches = rule.allowedValues.filter(option => new RegExp(
      `(?<![\\p{L}\\p{N}_])${escape(option)}(?![\\p{L}\\p{N}_])`, "iu").test(request));
    if (matches.length > 1) return;
    // A field-qualified first word may abbreviate a reviewed option. Require
    // an exact token and a unique match, including across other controls.
    if (!candidates.length && !matches.length) {
      const short = new RegExp(field + "\\s+([\\p{L}][\\p{L}\\p{N}-]{2,})" + "(?=\\s*(?:[,;.!]|$|and\\s+then\\b|then\\b))", "iu").exec(request)?.[1];
      if (short) {
        const startsWith = (option: string) => option.split(/\s+/)[0].toLowerCase() === short.toLowerCase();
        const options = rule.allowedValues.filter(startsWith);
        if (options.length === 1 && !otherChoices.some(startsWith)) candidates.push(options[0]);
      }
    }
    if (!candidates.length && matches.length === 1 && !otherChoices.some(choice => choice.toLowerCase() === matches[0].toLowerCase())) candidates.push(matches[0]);
  }
  if (!candidates.length) return;
  const resolved = candidates.map(candidate => {
    const text = candidate.trim();
    if (rule.valuePolicy === "visitor_choice") {
      const choices = rule.allowedValues.filter(option => option.toLowerCase() === text.toLowerCase());
      return choices.length === 1 ? choices[0] : undefined;
    }
    return validVisitorValue(rule, text) ? text : undefined;
  });
  return resolved.every(candidate => candidate !== undefined && candidate === resolved[0]) ? resolved[0] : undefined;
}
