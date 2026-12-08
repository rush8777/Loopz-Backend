import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, lt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { agentSkills, geoAgentUsage, interfacePages as pages, interfaceScanSessions as sessions, memberships, pageDefinitions, sites } from "../db/schema.js";
import { runEntitlementTransaction } from "../db/transaction.js";
import { authenticate } from "../middleware/authenticate.js";
import { requireOrgRole } from "../middleware/requireOrgRole.js";
import { approvedText, interfaceDefinition, routeOverlaps, scanElements } from "../lib/interfaceKnowledge/contracts.js";
import { enrichInterfaceDescriptions, ENRICHMENT_RESERVATION } from "../lib/interfaceKnowledge/enrichment.js";
import { canEnrich, currentSemantics } from "../lib/interfaceKnowledge/semantics.js";
import { interfaceSiteOrigin, isInterfaceDevUrl, isLoopback, sameInterfaceEnvironment, taggedPageSample, validInterfaceSample } from "../lib/interfaceKnowledge/pageUrl.js";
import { pageScope, rescan, restrictActive, summarizePage } from "../lib/interfaceKnowledge/registry.js";
import { loadPagePathStats } from "../lib/pages/pageAggregation.js";
import { env } from "../config.js";
const adminPrefix = "/orgs/:orgId/sites/:siteId/knowledge/interface";
const editorPrefix = "/public/interface-editor";
const pagePath = "/pages/:pageId";
const tokenSchema = z.string().regex(/^(?:isc_)?[a-zA-Z0-9_-]{43}$/);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const version = z.number().int().positive();
const createInput = z.object({
    name: approvedText(100), url: z.url().max(500), route: z.string().max(180),
    description: approvedText(360, 0).default(""), mode: z.enum(["curated", "live"]).default("curated"),
}).strict();
const editInput = z.object({ version, draft: interfaceDefinition.optional(), name: approvedText(100).optional(),
    enabled: z.boolean().optional(), archived: z.boolean().optional() }).strict();
export function registerInterfaceKnowledge(app, db, provider, embedder) {
    const errors = (error, _request, reply) => {
        const status = error instanceof z.ZodError ? 400 : error.statusCode ?? 500;
        return reply.code(status).send({ error: status < 500 ? "invalid_interface_request" : "interface_request_failed" });
    };
    app.register(async (routes) => {
        routes.addHook("preHandler", authenticate);
        routes.addHook("preHandler", requireOrgRole(db, "ADMIN"));
        routes.addHook("preHandler", async (request, reply) => {
            const { siteId, orgId } = request.params;
            if (!await db.query.sites.findFirst({ where: and(eq(sites.id, siteId), eq(sites.orgId, orgId)) })) {
                return reply.code(404).send({ error: "site_not_found" });
            }
        });
        routes.setErrorHandler(errors);
        const load = (params, tx = db) => tx.query.interfacePages.findFirst({ where: and(pageScope(params), eq(pages.id, params.pageId)) });
        const details = (page) => ({
            ...summarizePage(page), draft: page.draft, active: page.active,
            enrichmentCandidates: page.draft.elements.filter(canEnrich).map(element => element.id),
        });
        routes.get("/tagged-pages", async (request) => {
            const { siteId, orgId } = request.params;
            const site = await db.query.sites.findFirst({ where: and(eq(sites.id, siteId), eq(sites.orgId, orgId)) });
            const origin = interfaceSiteOrigin(site?.domain ?? null);
            const tagged = await db.select({ id: pageDefinitions.id, name: pageDefinitions.name, rules: pageDefinitions.rules })
                .from(pageDefinitions).where(eq(pageDefinitions.siteId, siteId)).orderBy(pageDefinitions.name);
            const options = tagged.map(({ id, name, rules: rawRules }) => {
                const rules = rawRules;
                return { id, name, rules, sample: origin ? taggedPageSample(origin, rules, []) : null };
            });
            let observedPaths = [];
            if (origin && options.some(option => !option.sample)) {
                // A site ID can receive traffic from multiple origins. Only the connected
                // origin can provide a representative URL for this picker.
                observedPaths = (await loadPagePathStats(db, siteId, { origin }))
                    .sort((a, b) => b.views - a.views || b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
                    .map(({ pagePath }) => pagePath);
            }
            return { pages: options.map(({ id, name, rules, sample }) => ({
                    id, name, sample: sample ?? (origin && observedPaths.length ? taggedPageSample(origin, rules, observedPaths) : null),
                })) };
        });
        routes.get("/pages", async (request) => ({ pages: (await db.select().from(pages).where(pageScope(request.params)).limit(100)).map(summarizePage) }));
        routes.post("/pages", async (request, reply) => {
            const params = request.params;
            const input = createInput.parse(request.body);
            const site = await db.query.sites.findFirst({ where: and(eq(sites.id, params.siteId), eq(sites.orgId, params.orgId)) });
            const sample = validInterfaceSample(input.url, interfaceSiteOrigin(site?.domain ?? null), input.route);
            if (!sample) {
                return reply.code(400).send({ error: "invalid_interface_page_url" });
            }
            const target = new URL(sample.url);
            const created = await runEntitlementTransaction(db, async (tx) => {
                const rows = await tx.select({ route: pages.route, launchUrl: pages.launchUrl }).from(pages).where(pageScope(params)).limit(100);
                if (rows.length >= 100 || rows.some(page => sameInterfaceEnvironment(page.launchUrl, target) && routeOverlaps(page.route, input.route)))
                    return null;
                const [page] = await tx.insert(pages).values({
                    id: randomUUID(), orgId: params.orgId, siteId: params.siteId, name: input.name, route: input.route,
                    launchUrl: sample.url, updatedAt: new Date(),
                    draft: { schemaVersion: 1, description: input.description, mode: input.mode, audience: "all", liveEnabled: false, staleDays: 30, skillIds: [], elements: [] },
                }).returning();
                return page;
            });
            return created ? reply.code(201).send({ page: summarizePage(created) }) : reply.code(409).send({ error: "interface_route_conflict" });
        });
        routes.get(pagePath, async (request, reply) => {
            const page = await load(request.params);
            return page ? { page: details(page) } : reply.code(404).send({ error: "interface_page_not_found" });
        });
        routes.patch(pagePath, { bodyLimit: 200_000 }, async (request, reply) => {
            const params = request.params;
            const input = editInput.parse(request.body);
            const result = await runEntitlementTransaction(db, async (tx) => {
                const page = await load(params, tx);
                if (!page)
                    return "missing";
                if (page.version !== input.version)
                    return "conflict";
                const prior = new Map(page.draft.elements.map(element => [element.id, element]));
                const draft = input.draft ? { ...input.draft, elements: input.draft.elements.map(element => {
                        const previous = prior.get(element.id);
                        // Editing generated copy makes it manual. A rescan can keep its previous
                        // proof attached to unchanged copy so changed controls remain reviewable.
                        const unchangedProvenance = previous?.description === element.description &&
                            JSON.stringify(previous.semantic) === JSON.stringify(element.semantic);
                        return element.semantic && !currentSemantics(element) && !unchangedProvenance
                            ? { ...element, semantic: undefined } : element;
                    }) } : page.draft;
                const found = draft.skillIds.length ? await tx.select({ id: agentSkills.id }).from(agentSkills).where(and(eq(agentSkills.siteId, params.siteId), eq(agentSkills.orgId, params.orgId), inArray(agentSkills.id, draft.skillIds))) : [];
                if (found.length !== new Set(draft.skillIds).size)
                    return "skills";
                const previous = new Map(page.draft.elements.map(element => [element.id, element.destination]));
                const destinations = [...new Set(draft.elements.flatMap(element => element.destination && element.destination !== previous.get(element.id)
                        ? [element.destination] : []))];
                if (destinations.length) {
                    const targets = await tx.select({ route: pages.route, launchUrl: pages.launchUrl, id: pages.id }).from(pages)
                        .where(and(pageScope(params), inArray(pages.route, destinations)));
                    const origin = new URL(page.launchUrl).origin;
                    if (destinations.some(route => !targets.some(target => target.route === route && target.id !== page.id && new URL(target.launchUrl).origin === origin))
                        || draft.elements.some(element => element.destination && destinations.includes(element.destination) && element.role !== "link"))
                        return "destination";
                }
                const active = restrictActive(page.active, draft);
                const permissionChanged = JSON.stringify(active) !== JSON.stringify(page.active) || input.enabled !== undefined || input.archived !== undefined;
                const [updated] = await tx.update(pages).set({
                    name: input.name ?? page.name, draft, active, enabled: input.enabled ?? page.enabled, archived: input.archived ?? page.archived,
                    revision: permissionChanged && active ? randomUUID() : page.revision, version: page.version + 1, updatedAt: new Date(),
                }).where(and(eq(pages.id, page.id), eq(pages.version, input.version))).returning();
                return updated ?? "conflict";
            });
            if (typeof result === "string")
                return reply.code(result === "missing" ? 404 : result === "skills" || result === "destination" ? 400 : 409).send({ error: "interface_" + result });
            return { page: details(result) };
        });
        routes.post(pagePath + "/approve", async (request, reply) => {
            const params = request.params;
            const input = z.object({ version }).strict().parse(request.body);
            const page = await load(params);
            if (!page || page.archived)
                return reply.code(404).send({ error: "interface_page_not_found" });
            const [updated] = await db.update(pages).set({ active: page.draft, revision: randomUUID(), version: input.version + 1, updatedAt: new Date() })
                .where(and(eq(pages.id, page.id), eq(pages.version, input.version))).returning();
            return updated ? { page: details(updated) } : reply.code(409).send({ error: "interface_conflict" });
        });
        routes.delete(pagePath, async (request, reply) => {
            const params = request.params;
            await db.delete(pages).where(and(pageScope(params), eq(pages.id, params.pageId)));
            return reply.code(204).send();
        });
        routes.post(pagePath + "/scan", { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } }, async (request, reply) => {
            const page = await load(request.params);
            if (!page || page.archived)
                return reply.code(404).send({ error: "interface_page_not_found" });
            const url = new URL(page.launchUrl);
            // Saved loopback pages can outlive the opt-in, so check it again before issuing a scan token.
            if (isLoopback(url) && !isInterfaceDevUrl(url))
                return reply.code(400).send({ error: "invalid_interface_page_url" });
            const token = "isc_" + randomBytes(32).toString("base64url");
            const now = Date.now();
            await db.delete(sessions).where(lt(sessions.expiresAt, new Date(now)));
            await db.insert(sessions).values({ tokenHash: digest(token), pageId: page.id, userId: request.user.id, origin: url.origin, expiresAt: new Date(now + 600_000) });
            url.searchParams.set("movcues_editor_token", token);
            return reply.code(201).send({ launchUrl: url.toString() });
        });
        routes.post(pagePath + "/enrich", { config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, async (request, reply) => {
            const params = request.params;
            const page = await load(params);
            const input = z.object({ ids: z.array(z.uuid()).min(1).max(8), version: version.optional() }).strict().parse(request.body);
            if (!page || page.archived)
                return reply.code(404).send({ error: "interface_page_not_found" });
            if (input.version !== undefined && page.version !== input.version)
                return reply.code(409).send({ error: "interface_conflict" });
            if (!provider)
                return reply.code(503).send({ error: "interface_provider_unavailable" });
            const ids = new Set(input.ids);
            const elements = page.draft.elements.filter(element => ids.has(element.id) && canEnrich(element));
            if (!elements.length)
                return { suggestions: [], uncertain: [], version: page.version };
            const day = new Date().toISOString().slice(0, 10);
            const reserved = ENRICHMENT_RESERVATION;
            if (env.GEO_AGENT_DAILY_TOKEN_LIMIT < reserved)
                return reply.code(429).send({ error: "geo_agent_daily_limit" });
            const [usage] = await db.insert(geoAgentUsage).values({ siteId: page.siteId, day, tokens: reserved }).onConflictDoUpdate({
                target: [geoAgentUsage.siteId, geoAgentUsage.day], set: { tokens: sql `${geoAgentUsage.tokens} + ${reserved}` },
                setWhere: lte(geoAgentUsage.tokens, env.GEO_AGENT_DAILY_TOKEN_LIMIT - reserved),
            }).returning();
            if (!usage)
                return reply.code(429).send({ error: "geo_agent_daily_limit" });
            let tokens = reserved;
            try {
                const result = await enrichInterfaceDescriptions(db, provider, embedder, page, elements, AbortSignal.timeout(16_000), used => { tokens = used; });
                const [current] = await db.select({ version: pages.version }).from(pages)
                    .where(and(pageScope(params), eq(pages.id, page.id), eq(pages.archived, false)));
                if (current?.version !== page.version)
                    return reply.code(409).send({ error: "interface_conflict" });
                return result;
            }
            catch {
                return reply.code(503).send({ error: "interface_enrichment_unavailable" });
            }
            finally {
                await db.update(geoAgentUsage).set({ tokens: sql `max(0, ${geoAgentUsage.tokens} - ${reserved} + ${tokens})` })
                    .where(and(eq(geoAgentUsage.siteId, page.siteId), eq(geoAgentUsage.day, day)));
            }
        });
    }, { prefix: adminPrefix });
    app.register(async (routes) => {
        routes.setErrorHandler(errors);
        routes.addHook("onRequest", async (_request, reply) => { reply.header("Cache-Control", "private, no-store"); });
        async function authorized(token, origin, exchanged) {
            const url = origin && URL.parse(origin);
            // Recheck the opt-in for both exchange and draft save so older tokens cannot bypass it.
            if (!url || (isLoopback(url) && !isInterfaceDevUrl(url)))
                return null;
            const [record] = await db.select({ session: sessions, page: pages }).from(sessions)
                .innerJoin(pages, eq(pages.id, sessions.pageId))
                .innerJoin(memberships, and(eq(memberships.orgId, pages.orgId), eq(memberships.userId, sessions.userId)))
                .where(and(eq(sessions.tokenHash, digest(token)), eq(sessions.origin, origin), eq(sessions.exchanged, exchanged), gt(sessions.expiresAt, new Date()), eq(pages.archived, false), inArray(memberships.role, ["ADMIN", "OWNER"]))).limit(1);
            return record ?? null;
        }
        routes.post("/exchange", { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } }, async (request, reply) => {
            const input = z.object({ token: tokenSchema }).strict().parse(request.body);
            if (!input.token.startsWith("isc_"))
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            const record = await authorized(input.token, request.headers.origin, false);
            if (!record)
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            const access = randomBytes(32).toString("base64url");
            const [changed] = await db.update(sessions).set({ tokenHash: digest(access), exchanged: true })
                .where(and(eq(sessions.tokenHash, record.session.tokenHash), eq(sessions.exchanged, false))).returning();
            if (!changed)
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            return { token: access, route: record.page.route, version: record.page.version, expiresAt: changed.expiresAt.toISOString() };
        });
        routes.post("/draft", { bodyLimit: 65_536 }, async (request, reply) => {
            const token = tokenSchema.safeParse(request.headers.authorization?.replace(/^Bearer /, ""));
            const record = token.success && await authorized(token.data, request.headers.origin, true);
            if (!record)
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            const input = scanElements.parse(request.body);
            if (input.version !== record.page.version)
                return reply.code(409).send({ error: "interface_conflict" });
            const now = new Date();
            const { draft, differences } = rescan(record.page, input, now);
            const [updated] = await db.update(pages).set({ draft, version: input.version + 1, lastScannedAt: now, updatedAt: now })
                .where(and(eq(pages.id, record.page.id), eq(pages.version, input.version))).returning();
            if (!updated)
                return reply.code(409).send({ error: "interface_conflict" });
            return { version: updated.version, differences };
        });
    }, { prefix: editorPrefix });
}
//# sourceMappingURL=interface-knowledge.js.map