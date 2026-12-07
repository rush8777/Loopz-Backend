import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../../db/client.js";
import { interfacePages } from "../../db/schema.js";
import { isLocationQuestion } from "../geoAgent/highlight.js";
import { resolveActionIntent } from "../geoAgent/intent.js";
import { interfaceDefinition, type InterfaceDefinition, type InterfaceElement } from "./contracts.js";
import { pageScope } from "./registry.js";
import { sameInterfaceEnvironment } from "./pageUrl.js";

export const MAX_NAVIGATION_PAGES = 250;
const MAX_HOPS = 6;
type Page = { id: string; name: string; route: string; revision: string; definition: InterfaceDefinition };
type Edge = { from: Page; to: Page; control: InterfaceElement };
export type NavigationGraph = ReturnType<typeof buildNavigationGraph>;

export async function eligibleNavigationPages(db: DbExecutor, scope: { orgId: string; siteId: string }, origin: URL,
  verified: boolean, eligiblePath: (path: string) => boolean, pageIds?: string[]): Promise<Page[]> {
  const rows = await db.select({ id: interfacePages.id, name: interfacePages.name, route: interfacePages.route,
    revision: interfacePages.revision, active: interfacePages.active, launchUrl: interfacePages.launchUrl })
    .from(interfacePages).where(and(pageScope(scope), eq(interfacePages.enabled, true), eq(interfacePages.archived, false),
      pageIds ? inArray(interfacePages.id, pageIds) : undefined, isNotNull(interfacePages.revision), verified ? undefined : sql`json_extract(${interfacePages.active}, '$.audience') = 'all'`))
    .orderBy(asc(interfacePages.route)).limit(MAX_NAVIGATION_PAGES);
  return rows.flatMap(row => {
    if (!row.revision || !sameInterfaceEnvironment(row.launchUrl, origin) || new URL(row.launchUrl).origin !== origin.origin
      || !eligiblePath(row.route)) return [];
    const definition = interfaceDefinition.safeParse(row.active);
    return definition.success ? [{ id: row.id, name: row.name, route: row.route, revision: row.revision, definition: definition.data }] : [];
  });
}

export function buildNavigationGraph(pages: Page[]) {
  const routes = new Map<string, Page | null>();
  for (const page of pages) {
    if (!page.route.includes(":")) routes.set(page.route, routes.has(page.route) ? null : page);
  }
  const edges = new Map<string, Edge[]>();
  for (const from of pages) {
    const targets = new Map<string, Edge[]>();
    const links = from.definition.elements.filter(control => control.readable && control.role === "link");
    const identity = (control: InterfaceElement) => JSON.stringify([control.label, control.container, control.parentLabel]);
    const groups = new Map<string, InterfaceElement[]>();
    for (const link of links) {
      const group = groups.get(identity(link)) ?? [];
      group.push(link);
      groups.set(identity(link), group);
    }
    for (const control of links) {
      const to = control.destination && routes.get(control.destination);
      if (!to || to.id === from.id) continue;
      const identical = groups.get(identity(control))!;
      if (identical.length > 1 && (!control.selectors.length || identical.some(element => element.id !== control.id
        && element.selectors.some(selector => control.selectors.includes(selector))))) continue;
      const choices = targets.get(to.id) ?? [];
      choices.push({ from, to, control });
      targets.set(to.id, choices);
    }
    edges.set(from.id, [...targets.values()].flatMap(choices => {
      const best = choices.filter(edge => edge.control.selectors.length);
      return best.length === 1 ? best : choices.length === 1 ? choices : [];
    }).sort((a, b) => Number(!!b.control.selectors.length) - Number(!!a.control.selectors.length)
      || a.to.route.localeCompare(b.to.route)));
  }
  return { pages: pages.map(page => ({ ...page, definition: { ...page.definition,
    elements: page.definition.elements.filter(control => !control.destination || routes.get(control.destination)) } })), edges, routes };
}

export function navigationEvidenceContext(graph: NavigationGraph | undefined, source: string) {
  return { related: graph?.edges.get(source)?.map(({ to }) => to), destinations: graph?.routes };
}

export function shortestPaths(graph: NavigationGraph, source: string) {
  const visited = new Map<string, Edge[]>([[source, []]]);
  const queue = [source];
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];
    const steps = visited.get(current)!;
    if (steps.length >= MAX_HOPS) continue;
    for (const edge of graph.edges.get(current) ?? []) {
      if (visited.has(edge.to.id)) continue;
      visited.set(edge.to.id, [...steps, edge]);
      queue.push(edge.to.id);
    }
  }
  return visited;
}

const ignored = new Set("where show me how can could should do i we to the a an my our in on of it one please find go get back open help page look button".split(" "));
function tokens(text: string) {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length > 1 && !ignored.has(word))
    .map(word => word.length > 4 && !word.endsWith("ss") ? word.replace(/s$/, "") : word));
}

function scoreTerms(terms: Set<string>, text: string) {
  const available = tokens(text);
  let score = 0;
  for (const term of terms) if (available.has(term)) score++;
  return score;
}

export type NavigationPlan = {
  schemaVersion: 1;
  destination: Page;
  steps: Edge[];
  control?: InterfaceElement;
};

export function planNavigation(graph: NavigationGraph, source: string, query: string) {
  const [question, history] = query.split("\n", 2);
  const intent = resolveActionIntent(question);
  const destination = intent.intent === "navigate" ? intent.target : "";
  if (intent.rejected || intent.explanationOnly || !destination && !isLocationQuestion(question)) return undefined;
  const terms = tokens(destination || question);
  if (!terms.size) return undefined;
  const prior = tokens(history ?? "");
  const paths = shortestPaths(graph, source);
  const choices = graph.pages.map(page => {
    if (destination) {
      const labels = [page.name, paths.get(page.id)?.at(-1)?.control.label ?? ""];
      const score = Math.max(...labels.map(label => {
        const labelTerms = tokens(label);
        const common = scoreTerms(terms, label);
        return common < terms.size ? 0 : (labelTerms.size === common ? 100 : 0) + common * 5;
      }));
      return { page, score, control: undefined };
    }
    const pageScore = scoreTerms(terms, page.name) * 5 + scoreTerms(terms, page.definition.description) * 2;
    const controls = page.definition.elements.filter(control => control.readable && !control.destination).map(control => ({
      control, score: scoreTerms(terms, control.label) * 5 + scoreTerms(terms, control.description) * 2,
    })).sort((a, b) => b.score - a.score);
    const leading = controls[0];
    const control = leading && leading.score >= 5 && leading.score > (controls[1]?.score ?? 0) ? leading.control : undefined;
    const score = Math.max(pageScore, leading?.score ?? 0);
    return { page, control, score: score + (score >= 5 ? scoreTerms(prior, page.name + " " + (control?.label ?? "")) : 0) };
  }).filter(choice => choice.score >= 5).sort((a, b) => b.score - a.score);
  const best = choices[0];
  if (!best || !destination && best.page.id === source) return undefined;
  const tied = choices.filter(choice => best.score - choice.score < 2);
  if (tied.length > 1) {
    const names = [...new Set(tied.slice(0, 3).map(choice => choice.page.name))];
    return { kind: "clarify" as const, message: names.length > 1 ? `Which page do you mean: ${names.join(" or ")}?`
      : "Which section of the product do you mean?" };
  }
  if (best.page.id === source) return { kind: "current" as const, message: `You’re already on the ${best.page.name} page.` };
  const steps = paths.get(best.page.id);
  if (!steps?.length) return { kind: "unreachable" as const, message: `Look for ${best.page.name}. I couldn’t verify a route from this page.` };
  const plan: NavigationPlan = { schemaVersion: 1, destination: best.page, steps, control: best.control };
  const directions = steps.map(({ from, to, control }) => `From ${from.name}, select “${control.label}” to open ${to.name}.`);
  if (plan.control) directions.push(`On ${plan.destination.name}, look for “${plan.control.label}”.`);
  return { kind: "planned" as const, plan, message: directions.join(" ") };
}

export function navigationSummary(result: NonNullable<ReturnType<typeof planNavigation>>) {
  return result.kind === "planned" ? {
    kind: result.kind, destination: result.plan.destination.name,
    steps: result.plan.steps.map(({ from, to, control }) => ({ from: from.name, to: to.name, control: control.label })),
  } : { kind: result.kind, message: result.message };
}
