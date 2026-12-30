import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DbExecutor } from "../../db/client.js";
import { interfacePages, pageDefinitions, sites } from "../../db/schema.js";
import type { PageRule } from "../pages/types.js";
import { approvedText, routeOverlaps } from "./contracts.js";
import { interfaceSiteOrigin, taggedPageSample, validInterfaceSample } from "./pageUrl.js";
import { pageScope } from "./registry.js";

type Scope = { siteId: string; orgId: string };
type TaggedPage = typeof pageDefinitions.$inferSelect;

function exactPath(row: TaggedPage, origin: string) {
  const rules = row.rules as PageRule[];
  if (rules.length !== 1 || rules[0].kind !== "include" || rules[0].operator !== "equals") return;
  const path = rules[0].value;
  if (!path.startsWith("/")) return;
  const sample = taggedPageSample(origin, rules, []);
  return sample?.route === path ? sample : undefined;
}

export function interfaceDraft(name: string, route: string, launchUrl: string, scope: Scope) {
  return {
    id: randomUUID(), orgId: scope.orgId, siteId: scope.siteId, route, name, launchUrl, updatedAt: new Date(),
    draft: { schemaVersion: 1 as const, description: "", mode: "curated" as const, audience: "all" as const,
      liveEnabled: false, staleDays: 30, skillIds: [], elements: [] },
  };
}

// Analytics groups can span many paths. Only a single exact, safe route
// can be shared. Existing drafts, approvals and analytics rules stay intact.
export async function syncPages(tx: DbExecutor, scope: Scope) {
  const site = await tx.query.sites.findFirst({ where: eq(sites.id, scope.siteId) });
  const origin = site?.orgId === scope.orgId && interfaceSiteOrigin(site.domain);
  if (!origin) return;
  const tagged = await tx.select().from(pageDefinitions).where(eq(pageDefinitions.siteId, scope.siteId));
  const registered = await tx.select().from(interfacePages).where(pageScope(scope)).limit(100);
  const exact = new Map<string, TaggedPage[]>();
  for (const row of tagged) {
    const sample = exactPath(row, origin);
    if (!sample) continue;
    const group = exact.get(sample.route) ?? [];
    group.push(row);
    exact.set(sample.route, group);
  }
  for (const [route, group] of exact) {
    if (group.length !== 1 || registered.length >= 100 || registered.some(page => routeOverlaps(page.route, route))) continue;
    const name = approvedText(100).safeParse(group[0].name);
    if (!name.success) continue;
    const [page] = await tx.insert(interfacePages).values(interfaceDraft(name.data, route, origin + route, scope))
      .onConflictDoNothing().returning();
    if (page) registered.push(page);
  }
  for (const page of registered) {
    if (!page.enabled || page.archived || exact.has(page.route) || page.route.includes(":")) continue;
    const sample = validInterfaceSample(page.launchUrl, origin);
    if (sample?.route !== page.route) continue;
    await tx.insert(pageDefinitions).values({
      siteId: scope.siteId, name: page.name,
      rules: [{ id: randomUUID(), kind: "include", operator: "equals", value: page.route }],
    });
  }
}
