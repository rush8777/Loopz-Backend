import { interfaceDraft, syncPages } from "../lib/interfaceKnowledge/pageSync.js";
import { currentPublicChunk } from "../lib/knowledge/retrieval.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, gt, inArray, lt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { geoExecutionPolicies, agentSkills, geoAgentUsage, interfacePreviews, interfacePages as pages, interfaceScanSessions as sessions, memberships, pageDefinitions, sites } from "../db/schema.js";
import { runEntitlementTransaction } from "../db/transaction.js";
import { authenticate } from "../middleware/authenticate.js";
import { requireOrgRole } from "../middleware/requireOrgRole.js";
import { approvedText, interfaceDefinition, interfaceSemantics, matchInterfaceRoute, routeOverlaps, scanElements } from "../lib/interfaceKnowledge/contracts.js";
import { enrichInterfaceDescriptions, ENRICHMENT_RESERVATION } from "../lib/interfaceKnowledge/enrichment.js";
import { canEnrich, currentSemantics, genericDescription, needsDescription } from "../lib/interfaceKnowledge/semantics.js";
import { interfaceSiteOrigin, isInterfaceDevUrl, isLoopback, sameInterfaceEnvironment, taggedPageSample, validInterfaceSample } from "../lib/interfaceKnowledge/pageUrl.js";
import { autoApproveScan, pageScope, rescan, restrictActive, summarizePage } from "../lib/interfaceKnowledge/registry.js";
import { loadPagePathStats } from "../lib/pages/pageAggregation.js";
import { prepareExecutionControlReviews, reviewKey } from "../lib/skills/execution.js";
import { inheritedDefaults, loadExecutionPolicy, policyOperation, policySchema, v2Enabled } from "../lib/geoAgent/executionPolicy.js";
import { env } from "../config.js";
const adminPrefix = "/orgs/:orgId/sites/:siteId/knowledge/interface";
const editorPrefix = "/public/interface-editor";
const pagePath = "/pages/:pageId";
const tokenSchema = z.string().regex(/^(?:isc_)?[a-zA-Z0-9_-]{43}$/);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const version = z.number().int().positive();
const createInput = z.object({
    name: approvedText(100), url: z.url().max(500), route: z.string().max(180).optional(),
    description: approvedText(360, 0).default(""), mode: z.enum(["curated", "live"]).default("curated"),
}).strict();
const editInput = z.object({ version, liveEnabled: z.boolean().optional(), draft: interfaceDefinition.optional(), name: approvedText(100).optional(),
    enabled: z.boolean().optional(), archived: z.boolean().optional() }).strict()
    .refine(input => input.liveEnabled === undefined || (input.draft === undefined && input.name === undefined &&
    input.archived === undefined && (input.enabled === undefined || input.enabled === input.liveEnabled)));
const batchIds = z.array(z.uuid()).min(1).max(8);
const enrichRate = { config: { rateLimit: { max: 3, timeWindow: "1 minute" } } };
const scannerChange = z.object({
    id: z.uuid(),
    description: approvedText(360, 0),
    ai: z.object({ semantic: interfaceSemantics, proof: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
}).strict();
function needsEnrichment(element) {
    const semantic = currentSemantics(element);
    return canEnrich(element) || (element.readable && !!semantic && !semantic.suggestedRisk);
}
function scannerDescription(element) {
    const { id, label, role, container, selectors, description } = element;
    const semantic = currentSemantics(element);
    return { id, label, role, container, selectors, description, readable: element.readable, goals: semantic?.goals, provenance: semantic?.evidence.kind, suggestedRisk: semantic?.suggestedRisk,
        destination: element.destination, parentLabel: element.parentLabel,
        needsDescription: needsDescription(element), manuallyEdited: !!element.descriptionEdited || (!element.semantic && !genericDescription(element)) };
}
function scannerProof(sessionHash, page, id, description, semantic) {
    return createHmac("sha256", env.JWT_SECRET)
        .update(JSON.stringify(["interface-description-v1", sessionHash, page.id, page.version, id, description, interfaceSemantics.parse(semantic)]))
        .digest();
}
// Track only newly staged controls, scoped to this scanner session and exact
// draft version. Rotate after every write; a stale or forged token cannot
// promote an older excluded control. No new persistent state is needed.
function pendingScope(session) {
    return session.parentHash ?? session.tokenHash;
}
function pendingProof(session, pageId, version, ids) {
    const payload = Buffer.from(JSON.stringify(ids)).toString("base64url");
    const mac = createHmac("sha256", env.JWT_SECRET).update(JSON.stringify(["interface-pending-v1", session, pageId, version, payload])).digest("hex");
    return payload + "." + mac;
}
function pendingIds(proof, session, page) {
    if (!proof)
        return new Set();
    try {
        const ids = z.array(z.uuid()).max(160).parse(JSON.parse(Buffer.from(proof.split(".")[0], "base64url").toString()));
        const expected = pendingProof(session, page.id, page.version, ids);
        return expected.length === proof.length && timingSafeEqual(Buffer.from(expected), Buffer.from(proof)) ? new Set(ids) : undefined;
    }
    catch {
        return undefined;
    }
}
const scanIdentity = (element) => JSON.stringify([element.role, element.label, element.category, element.container,
    element.parentLabel, element.destination, element.selectors]);
export function registerInterfaceKnowledge(app, db, provider, embedder) {
    const errors = (error, _request, reply) => {
        const status = error instanceof z.ZodError ? 400 : error.statusCode ?? 500;
        return reply.code(status).send({ error: status < 500 ? "invalid_interface_request" : "interface_request_failed" });
    };
    async function enrich(reply, page, elements, finish) {
        if (!provider)
            return reply.code(503).send({ error: "interface_provider_unavailable" });
        if (!elements.length)
            return finish({ suggestions: [], uncertain: [], diagnostics: [], version: page.version, tokens: 0 });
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
        const cancelled = new AbortController();
        const disconnect = () => cancelled.abort();
        reply.raw.once("close", disconnect);
        if (reply.raw.destroyed)
            disconnect();
        try {
            const result = await enrichInterfaceDescriptions(db, provider, embedder, page, elements, AbortSignal.any([cancelled.signal, AbortSignal.timeout(16_000)]), used => { tokens = used; });
            return await finish({ ...result, tokens });
        }
        catch {
            return reply.code(503).send({ error: "interface_enrichment_unavailable" });
        }
        finally {
            reply.raw.removeListener("close", disconnect);
            await db.update(geoAgentUsage).set({ tokens: sql `max(0, ${geoAgentUsage.tokens} - ${reserved} + ${tokens})` })
                .where(and(eq(geoAgentUsage.siteId, page.siteId), eq(geoAgentUsage.day, day)));
        }
    }
    async function rebindUnchanged(tx, snapshot, page, active, revision) {
        const before = new Map(page.active?.elements.map(element => [element.id, element]));
        const after = new Map(active.elements.map(element => [element.id, element]));
        let rebound = false;
        const controls = snapshot.policy.controls.map(entry => {
            if (entry.siteId !== page.siteId || entry.pageId !== page.id || entry.rule.interfaceRevision !== page.revision)
                return entry;
            const prior = before.get(entry.rule.targetId), next = after.get(entry.rule.targetId);
            if (!prior || !next?.readable || JSON.stringify(prior) !== JSON.stringify(next))
                return entry;
            rebound = true;
            return { ...entry, rule: { ...entry.rule, interfaceRevision: revision } };
        });
        if (rebound)
            await tx.update(geoExecutionPolicies).set({ policy: { ...snapshot.policy, controls }, revision: randomUUID() })
                .where(and(eq(geoExecutionPolicies.orgId, page.orgId), eq(geoExecutionPolicies.revision, snapshot.revision)));
    }
    async function learningPage(tx, scope, sample, name, create = true) {
        const origin = new URL(sample.url).origin;
        const rows = await tx.select().from(pages).where(pageScope(scope)).limit(100);
        const matches = rows.filter(page => matchInterfaceRoute(page.route, sample.route));
        if (matches.length) {
            const page = matches[0];
            if (matches.length !== 1 || !page.enabled || page.archived || new URL(page.launchUrl).origin !== origin)
                return;
            return page;
        }
        if (rows.length >= 100 || rows.some(page => routeOverlaps(page.route, sample.route)))
            return;
        if (!create)
            return "new";
        const pageName = name || sample.route.split("/").at(-1)?.replaceAll("-", " ") || "Home";
        const [created] = await tx.insert(pages).values(interfaceDraft(pageName, sample.route, sample.url, scope))
            .onConflictDoNothing().returning();
        if (created)
            await syncPages(tx, scope);
        return created;
    }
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
            enrichmentCandidates: page.draft.elements.filter(needsEnrichment).map(element => element.id),
        });
        // Workspace-wide policy edited from an authenticated site settings surface.
        routes.get("/execution-policy", async (request) => {
            const { orgId, siteId } = request.params;
            const [row] = await db.select().from(geoExecutionPolicies).where(eq(geoExecutionPolicies.orgId, orgId)).limit(1);
            return { available: v2Enabled(siteId), revision: row?.revision ?? null,
                policy: row?.policy ?? { enabled: false, controls: [], denied: [] } };
        });
        routes.put("/execution-policy", async (request, reply) => {
            const { orgId, siteId } = request.params;
            if (!v2Enabled(siteId))
                return reply.code(403).send({ error: "execution_v2_disabled" });
            const input = z.object({ revision: z.string().nullable(), policy: policySchema }).strict().parse(request.body);
            const [prior] = await db.select().from(geoExecutionPolicies).where(eq(geoExecutionPolicies.orgId, orgId)).limit(1);
            if ((prior?.revision ?? null) !== input.revision)
                return reply.code(409).send({ error: "policy_conflict" });
            const changed = input.policy.controls.filter(entry => !prior?.policy.controls.some(old => isDeepStrictEqual(old, entry)));
            // Only the current site's administrator can change its controls. Never accept
            // a client-supplied proof for a changed rule, including a copied older proof.
            const otherPages = (policy) => (policy?.pages ?? []).filter(entry => entry.siteId !== siteId);
            const otherWebsites = (policy) => (policy?.websites ?? []).filter(entry => entry.siteId !== siteId);
            if (!isDeepStrictEqual(otherWebsites(input.policy), otherWebsites(prior?.policy)) ||
                !isDeepStrictEqual(otherPages(input.policy), otherPages(prior?.policy)) ||
                changed.some(entry => entry.siteId !== siteId) || prior?.policy.controls.some(old => old.siteId !== siteId && !input.policy.controls.some(entry => isDeepStrictEqual(old, entry)))) {
                return reply.code(403).send({ error: "invalid_policy_site" });
            }
            const reviews = await prepareExecutionControlReviews(db, { orgId, siteId }, changed.filter(entry => ["low", "moderate"].includes(entry.risk)).map(entry => ({ ...entry.rule, reviewed: true })), provider, async () => {
                const day = new Date().toISOString().slice(0, 10);
                const reserved = ENRICHMENT_RESERVATION;
                const [usage] = await db.insert(geoAgentUsage).values({ siteId, day, tokens: reserved }).onConflictDoUpdate({
                    target: [geoAgentUsage.siteId, geoAgentUsage.day], set: { tokens: sql `${geoAgentUsage.tokens} + ${reserved}` },
                    setWhere: lte(geoAgentUsage.tokens, env.GEO_AGENT_DAILY_TOKEN_LIMIT - reserved),
                }).returning({ tokens: geoAgentUsage.tokens });
                if (!usage)
                    return;
                return async (result) => {
                    await db.update(geoAgentUsage).set({ tokens: sql `max(0, ${geoAgentUsage.tokens} - ${reserved} + ${result.totalTokens})` })
                        .where(and(eq(geoAgentUsage.siteId, siteId), eq(geoAgentUsage.day, day)));
                };
            });
            for (const entry of changed) {
                delete entry.rule.semanticReview;
                const proof = reviews.get(reviewKey(entry.rule));
                if (proof)
                    entry.rule.semanticReview = proof;
            }
            const saved = await runEntitlementTransaction(db, async (tx) => {
                const [current] = await tx.select().from(geoExecutionPolicies).where(eq(geoExecutionPolicies.orgId, orgId)).limit(1);
                if ((current?.revision ?? null) !== input.revision)
                    return;
                // Validate tenant/site/page identity and published interface revision, not
                // merely the submitted target reference. Stale entries may be removed.
                const websiteIds = [...new Set([...(input.policy.websites ?? []).map(entry => entry.siteId), ...(input.policy.pages ?? []).map(entry => entry.siteId)])];
                if (websiteIds.length) {
                    const found = await tx.select({ id: sites.id }).from(sites).where(and(eq(sites.orgId, orgId), inArray(sites.id, websiteIds)));
                    if (found.length !== websiteIds.length)
                        return null;
                }
                const pageIds = [...new Set([...input.policy.controls.map(entry => entry.pageId), ...(input.policy.pages ?? []).map(entry => entry.pageId)])];
                const candidatePages = pageIds.length ? await tx.select().from(pages).where(and(eq(pages.orgId, orgId), inArray(pages.id, pageIds))) : [];
                if (input.policy.pages?.some(entry => !candidatePages.some(page => page.id === entry.pageId && page.siteId === entry.siteId)))
                    return null;
                for (const entry of input.policy.controls) {
                    const page = candidatePages.find(page => page.id === entry.pageId && page.siteId === entry.siteId);
                    const target = page?.active?.elements.find(target => target.id === entry.rule.targetId && target.readable);
                    const unchanged = current?.policy.controls.some(old => isDeepStrictEqual(old, entry));
                    if (!page?.active || !page.revision || page.revision !== entry.rule.interfaceRevision || page.route !== entry.rule.page || !target) {
                        if (unchanged)
                            continue;
                        return null;
                    }
                    if (["low", "moderate"].includes(entry.risk) && !policyOperation({ revision: "", policy: { ...input.policy, enabled: true, denied: [] } }, entry.siteId, { ...page, revision: page.revision }, target))
                        return null;
                }
                const revision = randomUUID();
                await tx.insert(geoExecutionPolicies).values({ orgId, revision, policy: input.policy })
                    .onConflictDoUpdate({ target: geoExecutionPolicies.orgId, set: { revision, policy: input.policy } });
                return { available: true, revision, policy: input.policy };
            });
            return saved === null ? reply.code(422).send({ error: "invalid_policy_target" }) : saved ?? reply.code(409).send({ error: "policy_conflict" });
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
        routes.post("/sync-pages", async (request, reply) => {
            await runEntitlementTransaction(db, tx => syncPages(tx, request.params));
            return reply.code(204).send();
        });
        routes.get("/pages", async (request) => {
            const rows = await db.select({ page: pages, preview: interfacePreviews.updatedAt }).from(pages)
                .leftJoin(interfacePreviews, eq(interfacePreviews.pageId, pages.id))
                .where(pageScope(request.params)).limit(100);
            return { pages: rows.map(({ page, preview }) => ({ ...summarizePage(page), preview })) };
        });
        routes.get(pagePath + "/preview", async (request, reply) => {
            const params = request.params;
            const [row] = await db.select({ image: interfacePreviews.image }).from(interfacePreviews)
                .innerJoin(pages, eq(pages.id, interfacePreviews.pageId))
                .where(and(pageScope(params), eq(pages.id, params.pageId)));
            if (!row)
                return reply.code(404).send({ error: "preview_missing" });
            return reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff")
                .type("image/jpeg").send(Buffer.from(row.image, "base64"));
        });
        routes.delete(pagePath + "/preview", async (request, reply) => {
            const page = await load(request.params);
            if (!page)
                return reply.code(404).send({ error: "page_not_found" });
            await db.delete(interfacePreviews).where(eq(interfacePreviews.pageId, page.id));
            return reply.code(204).send();
        });
        routes.post("/pages", async (request, reply) => {
            const params = request.params;
            const input = createInput.parse(request.body);
            const site = await db.query.sites.findFirst({ where: and(eq(sites.id, params.siteId), eq(sites.orgId, params.orgId)) });
            const sample = validInterfaceSample(input.url, interfaceSiteOrigin(site?.domain ?? null), input.route?.trim() || undefined);
            if (!sample) {
                return reply.code(400).send({ error: "invalid_interface_page_url" });
            }
            const target = new URL(sample.url);
            const route = input.route?.trim() || sample.route;
            const created = await runEntitlementTransaction(db, async (tx) => {
                const rows = await tx.select({ route: pages.route, launchUrl: pages.launchUrl }).from(pages).where(pageScope(params)).limit(100);
                if (rows.length >= 100 || rows.some(page => sameInterfaceEnvironment(page.launchUrl, target) && routeOverlaps(page.route, route)))
                    return null;
                const pageDraft = interfaceDraft(input.name, route, sample.url, params);
                const [page] = await tx.insert(pages).values({
                    ...pageDraft, draft: { ...pageDraft.draft, description: input.description, mode: input.mode },
                }).returning();
                await syncPages(tx, params);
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
                if (input.liveEnabled !== undefined) {
                    const combined = input.enabled !== undefined;
                    if (page.archived || (!combined && !page.enabled))
                        return "conflict";
                    const draft = { ...page.draft, liveEnabled: input.liveEnabled };
                    // First activation approves the scanned draft. Later toggles preserve pending edits.
                    const active = page.active ? { ...page.active, liveEnabled: input.liveEnabled }
                        : combined && input.liveEnabled ? draft : null;
                    const enabled = input.enabled ?? page.enabled;
                    const changed = active && (active.liveEnabled !== page.active?.liveEnabled || enabled !== page.enabled);
                    const revision = changed ? randomUUID() : page.revision;
                    const [updated] = await tx.update(pages).set({ draft, active, enabled, revision, version: input.version + 1, updatedAt: new Date() })
                        .where(and(eq(pages.id, page.id), eq(pages.version, input.version))).returning();
                    if (!updated)
                        return "conflict";
                    if (changed && page.active && active && revision) {
                        const snapshot = await loadExecutionPolicy(tx, page.orgId, page.siteId);
                        if (snapshot)
                            await rebindUnchanged(tx, snapshot, page, active, revision);
                    }
                    return updated;
                }
                const prior = new Map(page.draft.elements.map(element => [element.id, element]));
                const draft = input.draft ? { ...input.draft, elements: input.draft.elements.map(element => {
                        const previous = prior.get(element.id);
                        // Editing generated copy makes it manual. A rescan can keep its previous
                        // proof attached to unchanged copy so changed controls remain reviewable.
                        if (previous && previous.description !== element.description && !currentSemantics(element)) {
                            return { ...element, semantic: undefined, descriptionEdited: true };
                        }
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
        routes.post("/learn", async (request, reply) => {
            const scope = request.params;
            const input = z.object({ url: z.url().max(500).optional() }).strict().parse(request.body ?? {});
            const site = await db.query.sites.findFirst({ where: and(eq(sites.id, scope.siteId), eq(sites.orgId, scope.orgId)) });
            const origin = interfaceSiteOrigin(site?.domain ?? null);
            const sample = origin && validInterfaceSample(input.url ?? origin + "/", origin);
            if (!sample)
                return reply.code(400).send({ error: "invalid_interface_page_url" });
            const page = await runEntitlementTransaction(db, tx => learningPage(tx, scope, sample, undefined));
            if (!page || page === "new")
                return reply.code(409).send({ error: "interface_route_conflict" });
            return launchScanner(page, request.user.id, true, reply);
        });
        routes.post(pagePath + "/scan", { config: { rateLimit: { max: 12, timeWindow: "1 minute" } } }, async (request, reply) => {
            const page = await load(request.params);
            if (!page || page.archived)
                return reply.code(404).send({ error: "interface_page_not_found" });
            const input = z.object({ continuous: z.boolean().optional() }).strict().parse(request.body ?? {});
            return launchScanner(page, request.user.id, !!input.continuous, reply);
        });
        async function launchScanner(page, userId, continuous, reply) {
            const url = new URL(page.launchUrl);
            // Saved loopback pages can outlive the opt-in, so check it again before issuing a scan token.
            if (isLoopback(url) && !isInterfaceDevUrl(url))
                return reply.code(400).send({ error: "invalid_interface_page_url" });
            await runEntitlementTransaction(db, tx => syncPages(tx, page));
            const token = "isc_" + randomBytes(32).toString("base64url");
            const now = Date.now();
            await db.delete(sessions).where(lt(sessions.expiresAt, new Date(now)));
            await db.insert(sessions).values({ tokenHash: digest(token), pageId: page.id, userId, continuous, origin: url.origin, expiresAt: new Date(now + (continuous ? 3_600_000 : 600_000)) });
            url.searchParams.set("movcues_editor_token", token);
            return reply.code(201).send({ launchUrl: url.toString() });
        }
        routes.post(pagePath + "/enrich", enrichRate, async (request, reply) => {
            const params = request.params;
            const page = await load(params);
            const input = z.object({ ids: batchIds, version: version.optional() }).strict().parse(request.body);
            if (!page || page.archived)
                return reply.code(404).send({ error: "interface_page_not_found" });
            if (input.version !== undefined && page.version !== input.version)
                return reply.code(409).send({ error: "interface_conflict" });
            const ids = new Set(input.ids);
            return enrich(reply, page, page.draft.elements.filter(element => ids.has(element.id) && needsEnrichment(element)), async (result) => {
                const [current] = await db.select({ version: pages.version }).from(pages)
                    .where(and(pageScope(params), eq(pages.id, page.id), eq(pages.archived, false)));
                if (current?.version !== page.version)
                    return reply.code(409).send({ error: "interface_conflict" });
                return result;
            });
        });
    }, { prefix: adminPrefix });
    app.register(async (routes) => {
        routes.setErrorHandler(errors);
        routes.addHook("onRequest", async (_request, reply) => { reply.header("Cache-Control", "private, no-store"); });
        async function scanDestinations(tx, page) {
            const rows = await tx.select({ route: pages.route, launchUrl: pages.launchUrl }).from(pages)
                .where(and(pageScope(page), eq(pages.archived, false), eq(pages.enabled, true))).limit(100);
            const origin = new URL(page.launchUrl).origin;
            return new Set(rows.filter(row => row.route !== page.route && !row.route.includes(":")
                && new URL(row.launchUrl).origin === origin).map(row => row.route));
        }
        async function authorized(token, origin, exchanged) {
            const url = origin && URL.parse(origin);
            // Recheck the opt-in for both exchange and draft save so older tokens cannot bypass it.
            if (!url || (isLoopback(url) && !isInterfaceDevUrl(url)))
                return null;
            const [record] = await db.select({ session: sessions, page: pages }).from(sessions)
                .innerJoin(pages, eq(pages.id, sessions.pageId))
                .innerJoin(memberships, and(eq(memberships.orgId, pages.orgId), eq(memberships.userId, sessions.userId)))
                .where(and(eq(sessions.tokenHash, digest(token)), eq(sessions.origin, origin), eq(sessions.exchanged, exchanged), gt(sessions.expiresAt, new Date()), eq(pages.archived, false), inArray(memberships.role, ["ADMIN", "OWNER"]))).limit(1);
            if (record?.session.parentHash) {
                const root = await db.query.interfaceScanSessions.findFirst({ where: and(eq(sessions.tokenHash, record.session.parentHash), eq(sessions.continuous, true), eq(sessions.userId, record.session.userId), gt(sessions.expiresAt, new Date())) });
                if (!root)
                    return null;
            }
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
            if (changed.continuous) {
                const routes = await db.select({ route: pages.route, launchUrl: pages.launchUrl }).from(pages)
                    .where(and(pageScope(record.page), eq(pages.enabled, true), eq(pages.archived, false))).limit(100);
                const patterns = routes.filter(page => page.route.includes(":") && new URL(page.launchUrl).origin === changed.origin)
                    .map(page => page.route);
                return { continuous: true, token: access, patterns, expiresAt: changed.expiresAt.toISOString() };
            }
            return scanAccess(record.page, access, changed.expiresAt);
        });
        async function scanAccess(page, access, expiresAt) {
            const destinationRoutes = await scanDestinations(db, page);
            return { destinationRoutes: [...destinationRoutes], token: access, route: page.route, version: page.version, expiresAt: expiresAt.toISOString(),
                autoApprove: inheritedDefaults(await loadExecutionPolicy(db, page.orgId, page.siteId), page.siteId, page.id).autoApprove,
                elements: page.draft.elements.map(scannerDescription) };
        }
        routes.post("/resume", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (request, reply) => {
            const record = await editorAccess(request);
            const input = z.object({ siteId: z.string().max(100), path: z.string().max(180), name: z.string().max(100).optional(), save: z.literal(true).optional() }).strict().parse(request.body);
            if (!record?.session.continuous || !await db.query.sites.findFirst({
                where: and(eq(sites.id, record.page.siteId), eq(sites.publicId, input.siteId)), columns: { id: true },
            }))
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            const pattern = input.path.includes(":");
            const sample = pattern ? undefined : validInterfaceSample(record.session.origin + input.path, record.session.origin);
            if (!pattern && (!sample || !input.path.startsWith("/")))
                return reply.code(400).send({ error: "invalid_interface_page_url" });
            const name = approvedText(100).safeParse(input.name);
            const token = randomBytes(32).toString("base64url");
            const page = await runEntitlementTransaction(db, async (tx) => {
                // A parameterized route can only reuse an approved pattern, never register a raw record identifier.
                const page = sample ? await learningPage(tx, record.page, sample, name.success ? name.data : undefined, input.save === true)
                    : await tx.query.interfacePages.findFirst({ where: and(pageScope(record.page), eq(pages.route, input.path), eq(pages.enabled, true), eq(pages.archived, false)) });
                if (page === "new")
                    return page;
                if (page && new URL(page.launchUrl).origin !== record.session.origin)
                    return;
                if (!page)
                    return;
                await tx.insert(sessions).values({ tokenHash: digest(token), pageId: page.id, origin: record.session.origin,
                    userId: record.session.userId, parentHash: record.session.tokenHash, exchanged: true, expiresAt: record.session.expiresAt });
                return page;
            });
            if (!page)
                return reply.code(409).send({ error: "interface_route_conflict" });
            if (page === "new")
                return { newPage: true };
            return { ...await scanAccess(page, token, record.session.expiresAt), pageId: page.id };
        });
        routes.post("/stop", async (request, reply) => {
            const record = await editorAccess(request);
            if (!record?.session.continuous)
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            await db.delete(sessions).where(sql `(${sessions.tokenHash} = ${record.session.tokenHash} OR ${sessions.parentHash} = ${record.session.tokenHash})`);
            return reply.code(204).send();
        });
        async function editorAccess(request) {
            const token = tokenSchema.safeParse(request.headers.authorization?.replace(/^Bearer /, ""));
            return token.success ? authorized(token.data, request.headers.origin, true) : null;
        }
        routes.post("/enrich", enrichRate, async (request, reply) => {
            const record = await editorAccess(request);
            if (!record)
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            const input = z.object({ version, ids: batchIds, regenerate: z.literal(true).optional() }).strict().parse(request.body);
            if (input.version !== record.page.version)
                return reply.code(409).send({ error: "interface_conflict" });
            const ids = new Set(input.ids);
            const elements = record.page.draft.elements.filter(element => ids.has(element.id) &&
                (needsDescription(element) || input.regenerate && (ids.size === 1 || !element.descriptionEdited && !!currentSemantics(element))));
            return enrich(reply, record.page, elements, async (result) => {
                const current = await editorAccess(request);
                if (!current)
                    return reply.code(404).send({ error: "interface_scan_unavailable" });
                if (current.page.version !== input.version)
                    return reply.code(409).send({ error: "interface_conflict" });
                return { ...result, suggestions: result.suggestions.map(suggestion => ({ ...suggestion,
                        proof: scannerProof(record.session.tokenHash, record.page, suggestion.id, suggestion.description, suggestion.semantic).toString("hex"),
                    })) };
            });
        });
        routes.post("/descriptions", async (request, reply) => {
            const record = await editorAccess(request);
            if (!record)
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            const input = z.object({ version, changes: z.array(scannerChange).min(1).max(8), pending: z.string().max(10000).optional() }).strict().parse(request.body);
            if (input.version !== record.page.version)
                return reply.code(409).send({ error: "interface_conflict" });
            const pending = pendingIds(input.pending, pendingScope(record.session), record.page);
            if (!pending)
                return reply.code(400).send({ error: "invalid_interface_pending" });
            const byId = new Map(record.page.draft.elements.map(element => [element.id, element]));
            const changes = new Map();
            for (const { id, description, ai } of input.changes) {
                const prior = byId.get(id);
                if (!prior || changes.has(id))
                    return reply.code(400).send({ error: "invalid_interface_request" });
                const next = { ...prior, description, semantic: ai?.semantic, descriptionEdited: ai ? undefined : true };
                if (ai && (["inferred", "observed"].includes(ai.semantic.evidence.kind) && ai.semantic.evidence.id !== id || ai.semantic.evidence.kind === "documentation" && !await currentPublicChunk(db, { orgId: record.page.orgId, siteId: record.page.siteId }, ai.semantic.evidence.id) || !currentSemantics(next) || !timingSafeEqual(Buffer.from(ai.proof, "hex"), scannerProof(record.session.tokenHash, record.page, id, description, ai.semantic)))) {
                    return reply.code(400).send({ error: "invalid_interface_suggestion" });
                }
                if (!ai)
                    pending.delete(id);
                changes.set(id, next);
            }
            const draft = { ...record.page.draft, elements: record.page.draft.elements.map(element => changes.get(element.id) ?? element) };
            const [updated] = await db.update(pages).set({ draft, version: input.version + 1, updatedAt: new Date() })
                .where(and(eq(pages.id, record.page.id), eq(pages.version, input.version))).returning({ version: pages.version });
            if (!updated)
                return reply.code(409).send({ error: "interface_conflict" });
            return { version: updated.version, pending: pendingProof(pendingScope(record.session), record.page.id, updated.version, [...pending]), elements: [...changes.values()].map(scannerDescription) };
        });
        routes.post("/preview", { bodyLimit: 132_000, config: { rateLimit: { max: 8, timeWindow: "1 minute" } } }, async (request, reply) => {
            const record = await editorAccess(request);
            if (!record)
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            const input = z.object({ version, image: z.string().max(131072).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict().parse(request.body);
            const bytes = Buffer.from(input.image, "base64");
            if (bytes.length < 32 || bytes.toString("base64") !== input.image || bytes.readUInt16BE(0) !== 0xffd8 ||
                bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)
                return reply.code(400).send({ error: "invalid_preview" });
            const saved = await runEntitlementTransaction(db, async (tx) => {
                const page = await tx.query.interfacePages.findFirst({ where: and(eq(pages.id, record.page.id), eq(pages.version, input.version), eq(pages.archived, false)), columns: { id: true, lastScannedAt: true } });
                if (!page?.lastScannedAt)
                    return false;
                const values = { image: input.image, updatedAt: Date.now() };
                await tx.insert(interfacePreviews).values({ pageId: page.id, ...values })
                    .onConflictDoUpdate({ target: interfacePreviews.pageId, set: values });
                return true;
            });
            if (!saved)
                return reply.code(409).send({ error: "interface_conflict" });
            return { saved: true };
        });
        routes.post("/draft", { bodyLimit: 65_536 }, async (request, reply) => {
            const record = await editorAccess(request);
            if (!record)
                return reply.code(404).send({ error: "interface_scan_unavailable" });
            const input = scanElements.parse(request.body);
            if (input.version !== record.page.version)
                return reply.code(409).send({ error: "interface_conflict" });
            const pending = pendingIds(input.pending, pendingScope(record.session), record.page);
            if (!pending)
                return reply.code(400).send({ error: "invalid_interface_pending" });
            const now = new Date();
            const scanned = rescan(record.page, input, now);
            const destinations = input.elements.filter(element => element.destination);
            const originals = new Map(record.page.draft.elements.map(element => [element.id, element]));
            const observed = new Set(scanned.matched.map(item => item.id));
            for (const element of scanned.draft.elements) {
                if (!observed.has(element.id))
                    continue;
                const old = originals.get(element.id);
                if (!old)
                    pending.add(element.id);
                else if (scanIdentity(old) !== scanIdentity(element))
                    pending.delete(element.id);
            }
            const saved = await runEntitlementTransaction(db, async (tx) => {
                const snapshot = await loadExecutionPolicy(tx, record.page.orgId, record.page.siteId);
                const automatic = !!input.publish && inheritedDefaults(snapshot, record.page.siteId, record.page.id).autoApprove;
                if (destinations.length) {
                    const routes = await scanDestinations(tx, record.page);
                    if (destinations.some(element => element.role !== "link" || !routes.has(element.destination))) {
                        return "destination";
                    }
                }
                const { differences, matched } = scanned;
                if (record.session.parentHash && !input.publish && !differences.added && !differences.changed) {
                    return { updated: record.page, draft: record.page.draft, automatic: false, differences, matched };
                }
                // Recheck source visibility at publication, not just when AI proof was saved.
                const eligible = new Set(pending);
                if (automatic) {
                    const checked = new Map();
                    for (const element of scanned.draft.elements) {
                        if (!eligible.has(element.id) || !observed.has(element.id))
                            continue;
                        const evidence = currentSemantics(element)?.evidence;
                        if (evidence?.kind !== "documentation")
                            continue;
                        if (!checked.has(evidence.id))
                            checked.set(evidence.id, await currentPublicChunk(tx, record.page, evidence.id));
                        if (!checked.get(evidence.id))
                            eligible.delete(element.id);
                    }
                }
                const { draft, active } = automatic ? autoApproveScan(record.page, scanned.draft, matched, !!input.complete && !differences.overflow && !differences.ambiguous, eligible)
                    : { draft: scanned.draft, active: record.session.parentHash && record.page.active
                            ? restrictActive(record.page.active, scanned.draft) : record.page.active };
                const changed = JSON.stringify(active) !== JSON.stringify(record.page.active);
                const revision = changed && active ? randomUUID() : record.page.revision;
                const [updated] = await tx.update(pages).set({ draft, active, revision, version: input.version + 1, lastScannedAt: now, updatedAt: now })
                    .where(and(eq(pages.id, record.page.id), eq(pages.version, input.version))).returning();
                if (!updated)
                    return;
                if ((automatic || record.session.parentHash) && snapshot && changed && revision && active) {
                    await rebindUnchanged(tx, snapshot, record.page, active, revision);
                }
                return { updated, draft, automatic, differences, matched };
            });
            if (!saved)
                return reply.code(409).send({ error: "interface_conflict" });
            if (saved === "destination")
                return reply.code(400).send({ error: "interface_destination" });
            const { updated, draft, automatic, differences, matched } = saved;
            const byId = new Map(draft.elements.map(element => [element.id, element]));
            if (automatic)
                for (const element of draft.elements)
                    if (element.readable)
                        pending.delete(element.id);
            return { version: updated.version, automatic, pending: pendingProof(pendingScope(record.session), record.page.id, updated.version, [...pending]), differences, matches: matched.map(({ index, id }) => ({ index, element: scannerDescription(byId.get(id)) })) };
        });
    }, { prefix: editorPrefix });
}
//# sourceMappingURL=interface-knowledge.js.map