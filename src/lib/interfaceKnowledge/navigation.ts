import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../../db/client.js";
import { interfacePages } from "../../db/schema.js";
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
  // A route search needs a single choice. An explicitly selected control can
  // instead be verified by its own unique locator, even for a shared destination.
  const explicitEdges = new Map<string, Edge[]>();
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
    const choicesByDestination = [...targets.values()];
    const explicit = choicesByDestination.flatMap(choices => choices.filter(({ control }) =>
      control.selectors.length > 0 && !from.definition.elements.some(other =>
        other.role === "link" && other.id !== control.id && other.selectors.some(selector => control.selectors.includes(selector)))));
    edges.set(from.id, choicesByDestination.flatMap(choices => {
      const best = choices.filter(edge => edge.control.selectors.length);
      return best.length === 1 ? best : choices.length === 1 ? choices : [];
    }).sort((a, b) => Number(!!b.control.selectors.length) - Number(!!a.control.selectors.length)
      || a.to.route.localeCompare(b.to.route)));
    explicitEdges.set(from.id, [...explicit, ...(edges.get(from.id) ?? []).filter(edge => !edge.control.selectors.length)]);
  }
  return { approvedPages: pages, explicitEdges, pages: pages.map(page => ({ ...page, definition: { ...page.definition,
    elements: page.definition.elements.filter(control => !control.destination || routes.get(control.destination)) } })), edges, routes };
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

export type NavigationPlan = {
  schemaVersion: 1;
  destination: Page;
  steps: Edge[];
  control?: InterfaceElement;
};

export function navigationSummary(result: { kind: "planned"; plan: NavigationPlan }) {
  return { kind: result.kind, destination: result.plan.destination.name,
    steps: result.plan.steps.map(({ from, to, control }) => ({ from: from.name, to: to.name, control: control.label })) };
}
