import { liveScope, targetPermitted } from "../lib/geoAgent/liveScope.js";
import { initialLiveState, materializeLiveSnapshot, liveBudget, liveActionBudget, directLiveNavigation, liveFingerprint, liveInterfaceFingerprint, reasonLive, targetIdentity, semanticTargetIdentity, verifiedLiveGoal } from "../lib/geoAgent/liveExecution.js";
import { loadExecutionPolicy, policyOperation, policyCurrent, deniedByPolicy, policyAllowsRule } from "../lib/geoAgent/executionPolicy.js";
import { retrieveSkills } from "../lib/skills/retrieval.js";
import { explicitNumericValue } from "../lib/geoAgent/task.js";
import { currentExecutionSkill, operationFor, needsVisitorValue, validVisitorValue, explicitVisitorValue } from "../lib/skills/execution.js";
import { requestEmbeddings } from "../lib/geoAgent/queryEmbeddings.js";
import { trustedCandidates, objectiveKey, verifiedReveal } from "../lib/interfaceKnowledge/trusted.js";
import { retrieveGeoKnowledge, queryTerms } from "../lib/geoAgent/adaptiveRetrieval.js";
import { currentPublicChunk, currentKnowledgeMatches, knowledgeRevisionKey, listPublicResources, readPublicResource } from "../lib/knowledge/retrieval.js";
import { acceptsNewTask, activeDocumentSteps, graphPlan, taskClarification, taskEvent, taskOffer, taskStatus } from "../lib/geoAgent/task.js";
import { buildNavigationGraph, eligibleNavigationPages, navigationSummary, shortestPaths } from "../lib/interfaceKnowledge/navigation.js";
import { canHighlight, highlightAction, highlightId } from "../lib/geoAgent/highlight.js";
import { consumeScreen, currentDiscovered, readPolicy, SCREEN_CONSENT_MS, SCREEN_TICKET_MS } from "../lib/interfaceKnowledge/screen.js";
import { evidenceDescription } from "../lib/interfaceKnowledge/semantics.js";
import { currentInterfacePage, pageStatus } from "../lib/interfaceKnowledge/registry.js";
import { isInterfaceDevUrl } from "../lib/interfaceKnowledge/pageUrl.js";
import { createGeoLocalTrace } from "../lib/geoAgent/localTrace.js";
import { acceptGuidance, guidanceAction, guidanceClaim, guidanceEvent, liveGuidanceStates, recommendationDurationMs } from "../lib/geoAgent/guidanceContract.js";
import { createGuidance, entryDecision, guidanceDelivery, guidanceStatus, guideForRuntime, latestGuidance, resolveGuidanceGuide, sessionLive, sessionScope } from "../lib/geoAgent/guidance.js";
import { matchesRules } from "../lib/pages/pageMatcher.js";
import { matchesExperienceAudience } from "../lib/experiences/audience.js";
import { resolveDeliveryUserId } from "../lib/identity/deliveryIdentity.js";
import { geoAgentDefinitionSchema } from "../lib/experiences/validation.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { and, count, desc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "../config.js";
import { runEntitlementTransaction } from "../db/transaction.js";
import { agentSkills, experienceEvents, experiences, geoAgentConversations as conversations, geoAgentTurns as turns, geoAgentGuidance as guidanceSessions, geoAgentUsage as usage, sites, interfacePages } from "../db/schema.js";
import { issueVisitorToken, loadPublishedAgent, verifyCustomerIdentity, visitorClaims, visitorIsEligible } from "../lib/geoAgent/access.js";
import { answerFromKnowledge } from "../lib/geoAgent/answer.js";
import { geoAgentConfig } from "../lib/geoAgent/config.js";
import { authenticate } from "../middleware/authenticate.js";
import { requireOrgRole } from "../middleware/requireOrgRole.js";
const publicPath = "/public/sites/:siteId/geo-agent/:experienceId";
const adminPath = "/orgs/:orgId/sites/:siteId/experiences/:experienceId/geo-agent";
const MAX_TURNS = 40;
const RESERVATION = 24_000;
const TIMEOUT = 45_000;
const pageSchema = z.url().max(2000).refine(value => ["http:", "https:"].includes(new URL(value).protocol));
const questionSchema = z.string().trim().min(1).max(1000);
const requestIdSchema = z.uuid();
const day = (time) => time.toISOString().slice(0, 10);
const ndjson = "application/x-ndjson; charset=utf-8";
const expiresAt = (now) => new Date(now.getTime() + env.GEO_AGENT_RETENTION_DAYS * 86_400_000);
class GeoError extends Error {
    status;
    constructor(status, code) {
        super(code);
        this.status = status;
    }
}
function respondError(error, _request, reply) {
    if (error instanceof GeoError)
        return reply.code(error.status).send({ error: error.message });
    if (error instanceof z.ZodError)
        return reply.code(400).send({ error: "invalid_geo_agent_request" });
    const status = error.statusCode ?? 500;
    return reply.code(status).send({ error: status < 500 ? "invalid_geo_agent_request" : "geo_agent_request_failed" });
}
function conversationScope(runtime, id, now = new Date()) {
    const { agent, claims } = runtime;
    return and(eq(conversations.id, id), eq(conversations.siteId, agent.site.id), eq(conversations.experienceId, agent.experience.id), eq(conversations.versionId, agent.version.id), eq(conversations.owner, claims.sub), gte(conversations.expiresAt, now));
}
async function loadConversation(db, runtime, id) {
    const [conversation] = await db.select().from(conversations).where(conversationScope(runtime, id)).limit(1);
    if (!conversation)
        throw new GeoError(404, "conversation_not_found");
    return conversation;
}
// Site consent is conversation-scoped; every read/highlight still resolves an eligible
// approved page. Observation tickets remain bound to a single page, revision and turn.
function hasScreenAccess(access, page) {
    return !!page && !!access && page.active.liveEnabled && access.expiresAt > Date.now() &&
        (access.scope === "site" || access.pageId === page.id && access.revision === page.revision);
}
function siteScreenConsent(access, revoked) {
    return !revoked && access?.scope === "site" && access.expiresAt > Date.now()
        ? { consent: access.consent, expiresAt: access.expiresAt } : null;
}
function streamItem(stream, data) {
    if (!stream.destroyed)
        stream.write(JSON.stringify(data) + "\n");
}
export function registerGeoAgentRoutes(app, db, provider, embedder) {
    app.register(async (routes) => {
        routes.setErrorHandler(respondError);
        routes.addHook("onRequest", async (_request, reply) => { reply.header("Cache-Control", "private, no-store"); });
        const active = new Map();
        routes.addHook("onClose", async () => { for (const controller of active.values())
            controller.abort(); });
        async function published(request, url, continuation = false, connection = db) {
            const { siteId, experienceId } = request.params;
            const agent = await loadPublishedAgent(connection, siteId, experienceId, url, request.headers.origin, continuation);
            if (!agent)
                throw new GeoError(404, "geo_agent_unavailable");
            return agent;
        }
        async function authorize(request, continuation = false, connection = db) {
            const { url } = z.object({ url: pageSchema }).parse(request.query);
            const agent = await published(request, url, continuation, connection);
            const claims = visitorClaims(request.headers.authorization, agent);
            if (!claims)
                throw new GeoError(401, "geo_agent_session_required");
            if (!await visitorIsEligible(connection, agent, claims.identity))
                throw new GeoError(403, "geo_agent_ineligible");
            return { agent, claims };
        }
        routes.get("/resources", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request) => {
            const { agent, claims } = await authorize(request);
            const config = agent.definition.geoAgent;
            const scope = { orgId: agent.site.orgId, siteId: agent.site.id };
            const { url } = z.object({ url: pageSchema }).parse(request.query);
            const [documents, skills] = await Promise.all([
                listPublicResources(db, { ...scope, sourceIds: config.sourceIds }),
                retrieveSkills(db, scope, config.skillIds ?? [], "", { origin: agent.origin, verifiedIdentity: claims.identity,
                    permitted: true, workflowPage: new URL(url).pathname }, null, AbortSignal.timeout(5000), true),
            ]);
            return { documents, skills: skills.eligibleActions.filter(skill => !!skill.workflow || config.guidance?.enabled)
                    .map(skill => ({ id: skill.id, name: skill.name, description: skill.metadata.description, mode: skill.workflow?.mode ?? "guide" })) };
        });
        routes.get("/resources/:documentId", { config: { rateLimit: { max: 45, timeWindow: "1 minute" } } }, async (request) => {
            const { agent } = await authorize(request);
            const { documentId } = z.object({ documentId: z.string().min(1).max(64) }).parse(request.params);
            const article = await readPublicResource(db, { orgId: agent.site.orgId, siteId: agent.site.id,
                sourceIds: agent.definition.geoAgent.sourceIds, documentId });
            if (!article)
                throw new GeoError(404, "resource_not_found");
            return article;
        });
        function approvedPage(connection, runtime, url) {
            return currentInterfacePage(connection, { orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id }, new URL(url), !!runtime.claims.identity);
        }
        const scopeOf = (runtime) => ({ orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id });
        const currentLivePage = (tx, runtime, url) => liveScope(tx, scopeOf(runtime), new URL(url), !!runtime.claims.identity);
        const liveView = (page) => page && { page: page.route, revision: page.revision };
        async function availableScreen(runtime, url) {
            const page = await approvedPage(db, runtime, url);
            return page?.active.liveEnabled ? { page: page.route, revision: page.revision } : liveView(await currentLivePage(db, runtime, url));
        }
        const screenPath = "/conversations/:conversationId/screen-access";
        routes.post(screenPath, { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } }, async (request) => {
            const { conversationId } = request.params;
            const { url } = z.object({ url: pageSchema }).parse(request.query);
            const input = z.object({ revision: z.uuid(), scope: z.literal("site").optional() }).strict().parse(request.body);
            return runEntitlementTransaction(db, async (tx) => {
                const runtime = await authorize(request, false, tx);
                const conversation = await loadConversation(tx, runtime, conversationId);
                const page = !conversation.guidanceRevokedAt && await approvedPage(tx, runtime, url);
                const live = !conversation.guidanceRevokedAt && await currentLivePage(tx, runtime, url);
                const selected = page && page.active.liveEnabled && page.revision === input.revision ? page : live && live.revision === input.revision ? live : undefined;
                if (!selected)
                    throw new GeoError(403, "screen_unavailable");
                const consent = randomUUID();
                const expiresAt = Math.min(Date.now() + SCREEN_CONSENT_MS, runtime.claims.exp * 1000, conversation.expiresAt.getTime());
                await tx.update(conversations).set({ screenAccess: { consent, pageId: selected.id, revision: selected.revision, expiresAt, ...(input.scope && { scope: input.scope }) } })
                    .where(eq(conversations.id, conversation.id));
                return { consent, expiresAt };
            });
        });
        routes.delete(screenPath, async (request, reply) => {
            const runtime = await authorize(request);
            const { conversationId } = request.params;
            const { consent } = z.object({ consent: z.uuid() }).strict().parse(request.body);
            await db.update(conversations).set({ screenAccess: null, adaptiveTask: sql `case when ${conversations.adaptiveTask} is null then null else json_remove(${conversations.adaptiveTask}, '$.pendingValue') end` }).where(and(conversationScope(runtime, conversationId), sql `json_extract(${conversations.screenAccess}, '$.consent') = ${consent}`));
            return reply.code(204).send();
        });
        routes.post(screenPath + "/ticket", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (request) => {
            const { conversationId } = request.params;
            const { url } = z.object({ url: pageSchema }).parse(request.query);
            const input = z.object({ consent: z.uuid(), requestId: requestIdSchema, question: questionSchema.optional() }).strict().parse(request.body);
            const liveTicket = await runEntitlementTransaction(db, async (tx) => {
                const runtime = await authorize(request, false, tx);
                const conversation = await loadConversation(tx, runtime, conversationId);
                const registered = await approvedPage(tx, runtime, url);
                if (!conversation.adaptiveTask?.live && registered?.active.liveEnabled)
                    return;
                const page = await currentLivePage(tx, runtime, url);
                const access = conversation.screenAccess;
                if (!page || conversation.guidanceRevokedAt || !access || access.scope !== "site" || access.consent !== input.consent || access.expiresAt <= Date.now())
                    return;
                if (conversation.adaptiveTask?.live && conversation.adaptiveTask.live.policyRevision !== page.policy.revision)
                    throw new GeoError(403, "screen_unavailable");
                return issueLiveObservationTicket(tx, conversation, page, input.requestId);
            });
            if (liveTicket)
                return liveTicket;
            const check = async (tx) => {
                const runtime = await authorize(request, false, tx);
                const conversation = await loadConversation(tx, runtime, conversationId);
                const page = !conversation.guidanceRevokedAt && await approvedPage(tx, runtime, url);
                const access = conversation.screenAccess;
                if (!page || !access || access.consent !== input.consent || !hasScreenAccess(access, page))
                    throw new GeoError(403, "screen_unavailable");
                const objective = input.question ?? conversation.adaptiveTask?.request ?? conversation.adaptiveTask?.goal;
                const scope = { orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id, sourceIds: runtime.agent.definition.geoAgent.sourceIds };
                const sources = JSON.stringify(scope.sourceIds.slice().sort());
                const revisionKey = page.active.ordinaryDiscovery && page.active.discoverEnabled && objective ? await knowledgeRevisionKey(tx, scope) : "";
                return { page, access, conversation, objective, scope, sources, revisionKey, runtime };
            };
            const issue = async (tx, state, matches = [], trustedContext) => {
                const { page, access, conversation, objective } = state;
                const labels = objective && trustedContext ? trustedCandidates(matches, objective) : [];
                const ticket = randomUUID();
                await tx.update(conversations).set({ screenAccess: { ...access, pageId: page.id, revision: page.revision,
                        ticket, trustedLabels: labels, trustedContext, requestId: input.requestId, ticketExpiresAt: Date.now() + SCREEN_TICKET_MS } })
                    .where(eq(conversations.id, conversation.id));
                const expected = !input.question && conversation.adaptiveTask ? await reviewedGuideValue(tx, state.runtime, conversation.adaptiveTask, page) : undefined;
                return { ticket, policy: readPolicy(page, ticket, labels, expected) };
            };
            const started = performance.now();
            const prepared = await runEntitlementTransaction(db, async (tx) => {
                const state = await check(tx);
                if (state.page.active.mode !== "live" || !state.page.active.discoverEnabled || !state.page.active.ordinaryDiscovery || !state.objective)
                    return { reply: await issue(tx, state) };
                const cached = state.access.trustedContext;
                if (cached && cached.pageId === state.page.id && cached.revision === state.page.revision &&
                    cached.objective === objectiveKey(state.objective) && cached.sources === state.sources &&
                    cached.revisionKey === state.revisionKey && cached.expiresAt > Date.now()) {
                    const matches = await currentKnowledgeMatches(tx, state.scope, cached.chunks);
                    if (matches.length === cached.chunks.length) {
                        console.info("trusted_page_retrieval", { reused: true, matches: matches.length, embeddingCalls: 0, embeddingTokens: 0, durationMs: Math.round(performance.now() - started) });
                        return { reply: await issue(tx, state, matches, cached) };
                    }
                }
                return { state };
            });
            if (prepared.reply)
                return prepared.reply;
            const state = prepared.state;
            const objective = state.objective;
            const key = objectiveKey(objective);
            let matches = [];
            let embeddingCalls = 0, embeddingTokens = 0;
            // Never hold an entitlement transaction open across provider I/O.
            const signal = AbortSignal.timeout(3500);
            const embeddings = requestEmbeddings(embedder, signal);
            try {
                const query = { ...state.scope, publicOnly: true, question: objective, topK: 6, signal };
                matches = (await retrieveGeoKnowledge(db, embeddings.embedder, query, false, () => { })).matches;
                if (matches.length === 6 && !trustedCandidates(matches, objective).length && !signal.aborted) {
                    // Bounded expansion uses the same query embedding, not a second inference.
                    const expanded = await retrieveGeoKnowledge(db, embeddings.embedder, { ...query, topK: 8 }, false, () => { });
                    matches = [...new Map([...matches, ...expanded.matches].map(item => [item.chunkId, item])).values()].slice(0, 8);
                }
            }
            catch { /* keep completed first-pass evidence; otherwise abstain */ }
            finally {
                embeddings.finish();
                embeddingCalls = embeddings.usage.calls;
                embeddingTokens = embeddings.usage.tokens;
            }
            console.info("trusted_page_retrieval", { reused: false, matches: matches.length, embeddingCalls, embeddingTokens, durationMs: Math.round(performance.now() - started) });
            return runEntitlementTransaction(db, async (tx) => {
                const fresh = await check(tx);
                if (fresh.page.id !== state.page.id || fresh.page.revision !== state.page.revision || fresh.objective !== objective ||
                    fresh.sources !== state.sources || fresh.revisionKey !== state.revisionKey || !fresh.page.active.ordinaryDiscovery || !fresh.page.active.discoverEnabled ||
                    fresh.access.ticket !== state.access.ticket)
                    throw new GeoError(409, "screen_changed");
                // A source could be replaced, excluded or revoked during retrieval.
                const current = await currentKnowledgeMatches(tx, fresh.scope, matches.map(item => item.chunkId));
                const context = { pageId: fresh.page.id, revision: fresh.page.revision, objective: key, sources: fresh.sources, revisionKey: fresh.revisionKey,
                    expiresAt: Date.now() + 60_000, chunks: current.map(item => item.chunkId) };
                return issue(tx, fresh, current, context);
            });
        });
        function verifyFreshIdentity(runtime, identityToken) {
            const key = runtime.agent.definition.geoAgent.identityPublicKey;
            if (runtime.claims.identity && (!key || !identityToken ||
                verifyCustomerIdentity(identityToken, key, runtime.agent.site.publicId) !== runtime.claims.identity)) {
                throw new GeoError(401, "invalid_visitor_identity");
            }
        }
        function taskPages(tx, runtime, page, ids) {
            const { agent, claims } = runtime;
            return eligibleNavigationPages(tx, { orgId: agent.site.orgId, siteId: agent.site.id }, new URL(agent.origin), !!claims.identity, path => path === page || !path.includes(":") &&
                (!agent.definition.targeting.pageRules.length || matchesRules(path, agent.definition.targeting.pageRules)), ids);
        }
        function taskHighlight(runtime, task, page, element) {
            return { type: "highlight_element", label: "Show me where", expiresAt: task.expiresAt,
                actionId: highlightId({ turn: task.id + ":" + (task.plan.kind === "workflow" && task.plan.location ? 1 : task.revision), owner: runtime.claims.sub, widgetVersion: runtime.agent.version.id,
                    page: page.id, revision: page.revision, element, expiresAt: task.expiresAt }) };
        }
        function activeVisitorGuide(tx, runtime) {
            return tx.select({ id: guidanceSessions.id }).from(guidanceSessions).where(and(eq(guidanceSessions.siteId, runtime.agent.site.id), eq(guidanceSessions.owner, runtime.claims.sub), inArray(guidanceSessions.state, liveGuidanceStates), gte(guidanceSessions.expiresAt, new Date()))).limit(1);
        }
        async function taskInstruction(tx, runtime, task, page, access) {
            if (task.plan.kind === "document") {
                const steps = await activeDocumentSteps(tx, {
                    orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id, sourceIds: runtime.agent.definition.geoAgent.sourceIds,
                }, task.plan.chunk);
                const instruction = steps[task.step];
                if (!instruction)
                    return { valid: steps.length > 1, done: steps.length > 1, partial: steps.length === 1, instruction: "" };
                const matches = page?.active.elements.filter(element => canHighlight(element)
                    && element.label.toLowerCase() === instruction.target?.toLowerCase()) ?? [];
                const candidate = matches.length === 1 ? matches[0] : undefined;
                const destination = candidate?.destination;
                const rules = runtime.agent.definition.targeting.pageRules;
                const linkedPage = destination && (!rules.length || matchesRules(destination, rules))
                    ? await approvedPage(tx, runtime, new URL(destination, runtime.agent.origin).href) : null;
                const expected = linkedPage && linkedPage.id !== page?.id && linkedPage.route === destination ? linkedPage.id : undefined;
                const canFollowClick = !destination && candidate?.role === "link" && task.step + 1 < steps.length &&
                    /^(?:open|select|choose|click|go to)\b/i.test(instruction.text);
                return { valid: true, done: false, instruction: instruction.text, expected, canFollowClick,
                    target: !destination || expected ? candidate?.id : undefined };
            }
            if (task.plan.kind === "workflow") {
                const step = task.plan.steps[task.step];
                if (!step)
                    return { valid: true, done: true, instruction: task.reviewPending ? task.plan.review?.instruction ?? "Review the outcome and confirm." : "" };
                if (!page || step.page !== page.id || step.revision !== page.revision || !page.active.liveEnabled ||
                    ![...page.active.elements, ...currentDiscovered(access ?? null, page)].some(control => control.id === step.control && canHighlight(control)))
                    return { valid: false, done: false, instruction: "" };
                const temporary = !page.active.elements.some(control => control.id === step.control);
                if (temporary && (step.knowledge || !task.plan.location)) {
                    const proof = access?.discovery?.grounding?.[step.control];
                    if (!proof || proof.chunk !== step.knowledge || (task.request ?? task.goal) && proof.objective !== objectiveKey(task.request ?? task.goal) || !access?.trustedContext || access.trustedContext.revisionKey !== await knowledgeRevisionKey(tx, { orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id, sourceIds: runtime.agent.definition.geoAgent.sourceIds }) || !await currentPublicChunk(tx, {
                        orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id, sourceIds: runtime.agent.definition.geoAgent.sourceIds,
                    }, proof.chunk))
                        return { valid: false, done: false, instruction: "" };
                }
                if (task.plan.location)
                    return { valid: true, done: false, instruction: step.instruction, target: step.control };
                if (step.completion.type === "review_arrival") {
                    const review = task.plan.review;
                    if (task.plan.execution || review?.page !== step.completion.destination || review.revision !== step.completion.destinationRevision)
                        return { valid: false, done: false, instruction: "" };
                    return { valid: true, done: false, instruction: step.instruction, target: step.control, expected: review.page };
                }
                if (step.completion.type === "route") {
                    const destination = page.active.elements.find(control => control.id === step.control)?.destination;
                    const graph = destination && buildNavigationGraph(await taskPages(tx, runtime, page.route, [page.id, step.completion.destination]));
                    if (!graph || !graph.explicitEdges.get(page.id)?.some(edge => edge.control.id === step.control && edge.to.id === step.completion.destination)) {
                        return { valid: false, done: false, instruction: "" };
                    }
                    return { valid: true, done: false, instruction: step.instruction, target: step.control, expected: step.completion.destination };
                }
                return { valid: true, done: false, instruction: step.instruction, target: step.control };
            }
            const step = task.plan.steps[task.step];
            if (!page || !step || step.page !== page.id || step.revision !== page.revision)
                return { valid: false, done: false, instruction: "" };
            const graph = buildNavigationGraph(await taskPages(tx, runtime, page.route, [page.id, step.destination]));
            const edge = graph.edges.get(page.id)?.find(item => item.to.id === step.destination && item.control.id === step.control);
            return edge ? { valid: true, done: false, instruction: `On ${edge.from.name}, select “${edge.control.label}” to open ${edge.to.name}.`,
                expected: edge.to.id, target: edge.control.id } : { valid: false, done: false, instruction: "" };
        }
        async function executionRule(tx, runtime, task, page, access) {
            if (task.plan.kind !== "workflow" || !task.plan.execution || !task.executionConsent || !page ||
                !hasScreenAccess(access, page) || task.executionConsent !== access?.consent || task.status !== "guiding")
                return;
            const step = task.plan.steps[task.step];
            if (!step || step.page !== page.id || step.revision !== page.revision || step.temporary)
                return;
            const scope = { orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id };
            const snapshot = await loadExecutionPolicy(tx, scope.orgId, scope.siteId);
            const workflow = await currentExecutionSkill(tx, scope, runtime.agent.definition.geoAgent.skillIds, task.plan.execution);
            const target = page.active.elements.find(element => element.id === step.control);
            const rule = target && !deniedByPolicy(snapshot, scope.siteId, page, target) &&
                (task.plan.execution.policy ? policyCurrent(snapshot, task.plan.execution) && policyOperation(snapshot, scope.siteId, page, target)
                    : workflow && operationFor(workflow, page, target));
            const rules = workflow?.scope ?? page.active.elements.flatMap(element => {
                const permitted = policyOperation(snapshot, scope.siteId, page, element);
                return permitted ? [permitted] : [];
            });
            if (!rule || !target || pageStatus(page) !== "ready" || !policyAllowsRule(snapshot, scope.siteId, page, target, rule) || !(await taskInstruction(tx, runtime, task, page, access)).valid)
                return;
            const completion = step.completion;
            if (rule.operation === "navigate" ? completion.type !== "route"
                : rule.operation === "click" ? !["visible", "expanded"].includes(completion.type)
                    : completion.type !== "local_value")
                return;
            const expected = completion.type === "visible" ? page.active.elements.find(element => element.id === completion.target) : target;
            if (!expected || !canHighlight(expected))
                return;
            const targetView = ({ label, role, selectors, parentLabel, container, destination }) => ({ label, role, selectors, parentLabel, container, destination });
            const pending = task.pendingValue?.step === task.step && task.pendingValue.target === step.control &&
                task.pendingValue.pageRevision === page.revision && task.pendingValue.consent === access?.consent ? task.pendingValue.value : undefined;
            const name = rule.inputName ?? target.label;
            // An unnamed field is safe to bind only when it is the sole visitor input;
            // duplicate reviewed input names also require explicit clarification.
            const unique = rules.filter(needsVisitorValue).every(other => other.page === rule.page && other.targetId === rule.targetId ||
                !!rule.inputName && !!other.inputName && other.inputName.trim().toLowerCase() !== name.trim().toLowerCase());
            const explicit = unique && (!task.plan.execution.policy || snapshot?.policy.controls.some(entry => entry.siteId === scope.siteId && entry.pageId === page.id && entry.rule.targetId === target.id)) ? explicitVisitorValue(rule, task.request ?? task.goal, name, rules.filter(needsVisitorValue).flatMap(other => other.inputName ? [other.inputName] : []), rules.filter(other => other.targetId !== rule.targetId && other.valuePolicy === "visitor_choice").flatMap(other => other.allowedValues), rules.filter(other => other.valuePolicy === "visitor_number").length === 1) : undefined;
            const value = needsVisitorValue(rule) ? validVisitorValue(rule, pending) ? pending : explicit : rule.allowedValues[0];
            return { rule, target, policyRevision: snapshot?.revision, view: { target: targetView(target), expected: targetView(expected), completion: completion.type,
                    ...(value !== undefined && { value }),
                    ...(["visitor_checkbox", "checkbox_state"].includes(rule.valuePolicy ?? "") && { valueKind: "checkbox_state" }) } };
        }
        async function reviewedGuideValue(tx, runtime, task, page) {
            if (!page || taskStatus(task) !== "guiding" || task.plan.kind !== "workflow" || task.plan.execution)
                return;
            const step = task.plan.steps[task.step];
            if (!step || (step.completion.type !== "reviewed_value" && step.completion.type !== "visitor_value") || step.page !== page.id || step.revision !== page.revision)
                return;
            const scope = { orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id };
            const workflow = await currentExecutionSkill(tx, scope, runtime.agent.definition.geoAgent.skillIds, step.completion.skill);
            const target = page.active.elements.find(element => element.id === step.control);
            const rule = workflow && target && operationFor(workflow, page, target);
            if (rule && !needsVisitorValue(rule) && ["type", "select"].includes(rule.operation) && rule.allowedValues.length === 1) {
                if (step.completion.type === "visitor_value")
                    return rule.operation === "type" && explicitNumericValue(task.request ?? task.goal, step.completion.value)
                        ? { id: step.control, value: step.completion.value } : undefined;
                return { id: step.control, value: rule.allowedValues[0] };
            }
        }
        async function executionPresentation(tx, runtime, task, page, access) {
            const allowed = !task.operation && await executionRule(tx, runtime, task, page, access);
            const clarification = allowed ? taskClarification(task, allowed.view.value, allowed.rule) : undefined;
            return { automatic: !!allowed && !clarification, ...(clarification && { clarification }) };
        }
        const liveConsent = (conversation, task, page) => !!page && !conversation.guidanceRevokedAt && conversation.screenAccess?.scope === "site" &&
            conversation.screenAccess.expiresAt > Date.now() && conversation.screenAccess.consent === task.executionConsent &&
            page.policy.revision === task.live.policyRevision;
        async function issueLiveObservationTicket(tx, conversation, page, requestId) {
            const access = conversation.screenAccess;
            const ticket = randomUUID(), expiresAt = Math.min(Date.now() + SCREEN_TICKET_MS, access.expiresAt);
            const task = conversation.adaptiveTask;
            const prior = access.liveObservation?.taskId === task?.id ? access.liveObservation?.snapshot : undefined;
            const base = task?.executionConsent === access.consent && prior?.page === page.route && prior.revision === page.revision && prior.complete ? prior.ticket : undefined;
            // The observation belongs to the consent grant, not the execution
            // task JSON. Claim/result writes do not serialize the live catalog.
            await tx.update(conversations).set({ screenAccess: { ...access, liveObservation: base ? access.liveObservation : undefined, pageId: page.id, revision: page.revision, ticket, requestId, ticketExpiresAt: expiresAt } })
                .where(eq(conversations.id, conversation.id));
            const focusTerms = task?.live ? [...queryTerms(task.request ?? task.goal)].slice(0, 16) : [];
            return { ticket, requestId, expiresAt, policy: { page: page.route, revision: page.revision, mode: "live", elements: [], live: true, liveObservationId: ticket, ...(base && { liveBase: base }), focusTerms } };
        }
        function livePresentation(task, conversation, page, observe = false) {
            const state = task.live;
            const clarification = state.clarification && { id: task.id + ":" + task.revision, prompt: state.clarification, choices: [{ id: "manual", label: "Take control" }], input: { type: "text", maxLength: 160 } };
            return { id: task.id, revision: task.revision, status: taskStatus(task), expiresAt: task.expiresAt, execution: true, live: true,
                instruction: state.instruction ?? "Inspecting the interface.", step: state.actions + 1,
                automatic: task.status === "guiding" && !!state.pending && !task.operation && !state.reasoning,
                ...(clarification && { clarification }), canConfirm: !!state.review, uncertain: !!state.uncertain,
                ...(observe && { needsObservation: true }), screen: liveView(page), screenConsent: siteScreenConsent(conversation.screenAccess, conversation.guidanceRevokedAt) };
        }
        async function saveLive(tx, runtime, conversationId, task, priorRevision, increment = true) {
            if (increment)
                task.revision = priorRevision + 1;
            const [saved] = await tx.update(conversations).set({ adaptiveTask: task }).where(and(conversationScope(runtime, conversationId), sql `json_extract(${conversations.adaptiveTask}, '$.id') = ${task.id}`, sql `json_extract(${conversations.adaptiveTask}, '$.revision') = ${priorRevision}`)).returning({ id: conversations.id });
            if (!saved)
                throw new GeoError(409, "task_revision_changed");
        }
        function appendLiveReceipt(task, pending) {
            const state = task.live;
            state.actions++;
            task.step = state.actions;
            state.lastActionMs = Date.now() - (state.startedAt ?? Date.now());
            state.actionLatencyMsTotal = (state.actionLatencyMsTotal ?? 0) + (Date.now() - (task.operation?.claimedAt ?? Date.now()));
            state.firstActionMs ??= state.lastActionMs;
            state.history.push({ route: pending.route, label: pending.target.label, action: pending.action.action, destination: pending.target.destination,
                value: pending.action.value, key: targetIdentity(pending.target) });
            state.history = state.history.slice(-100);
            delete task.operation;
            delete state.pending;
            state.instruction = "Checking the result and the next action.";
        }
        async function allowedLiveAction(tx, runtime, page, task, target, action) {
            if (!targetPermitted(page, runtime.agent.site.id, target, action, task.request ?? task.goal, task.live.answers))
                return false;
            if (action.action === "navigate" && target.destination) {
                const destination = runtime.agent.origin + target.destination;
                if (runtime.agent.definition.targeting.pageRules.length && !matchesRules(target.destination, runtime.agent.definition.targeting.pageRules))
                    return false;
                const next = await currentLivePage(tx, runtime, destination);
                if (!next || next.policy.revision !== page.policy.revision)
                    return false;
            }
            return true;
        }
        async function prepareLiveAction(tx, runtime, page, task, snapshot, action, target) {
            if (!snapshot.complete || Date.now() - snapshot.capturedAt > 30_000 || snapshot.controls.filter(c => semanticTargetIdentity(c) === semanticTargetIdentity(target)).length !== 1 || !await allowedLiveAction(tx, runtime, page, task, target, action))
                return false;
            const key = liveFingerprint(page.route, snapshot, target, action);
            if ((task.live.seen[key] ?? 0) >= 1)
                return false;
            task.live.seen[key] = (task.live.seen[key] ?? 0) + 1;
            task.live.pending = { action, target, route: page.route, revision: page.revision, observedAt: snapshot.capturedAt };
            task.live.instruction = `Working with “${target.label}”.`;
            return true;
        }
        async function handleLiveEvent(tx, runtime, conversation, previous, input, url) {
            const task = structuredClone(previous);
            const state = task.live;
            const status = taskStatus(task);
            const page = await currentLivePage(tx, runtime, url);
            if (["expired", "completed", "cancelled"].includes(status))
                return livePresentation(task, conversation, page);
            if (input.event === "located" || input.event === "observe")
                throw new GeoError(409, "task_conflict");
            if (input.event !== "accept" && input.event !== "cancel" && input.event !== "sync" && input.revision !== task.revision) {
                if (input.event === "arrive")
                    return { ...livePresentation(task, conversation, page), refreshRequired: true };
                throw new GeoError(409, "task_revision_changed");
            }
            if (input.event === "sync")
                return { ...livePresentation(task, conversation, page), automatic: false, status: task.operation || state.reasoning ? "paused" : status };
            if (input.event === "cancel" || input.event === "take_control" || input.event === "pause") {
                task.status = input.event === "cancel" ? "cancelled" : "paused";
                if (input.event === "take_control")
                    delete task.executionConsent;
                state.uncertain = !!task.operation || state.uncertain;
                delete state.pending;
                delete task.operation;
                delete state.queue;
                delete state.reasoning;
                state.instruction = task.status === "cancelled" ? "Execution cancelled." : state.uncertain ? "Geo cannot verify the last action. Inspect the result manually." : "Execution paused.";
                await saveLive(tx, runtime, conversation.id, task, previous.revision);
                return livePresentation(task, conversation, page);
            }
            if (input.event === "accept") {
                if (status !== "ready" || !input.executionConsent || !page || !conversation.screenAccess || conversation.screenAccess.scope !== "site")
                    throw new GeoError(403, "execution_unavailable");
                task.executionConsent = conversation.screenAccess.consent;
                state.startedAt = Date.now();
                task.expiresAt = Math.min(task.expiresAt, state.startedAt + page.config.timeoutSeconds * 1000);
                task.status = "guiding";
            }
            else if (status === "ready")
                throw new GeoError(409, "task_conflict");
            if (!liveConsent(conversation, task, page) || !page || (await activeVisitorGuide(tx, runtime)).length)
                throw new GeoError(403, "execution_unavailable");
            if (input.event === "claim_operation") {
                const pending = state.pending;
                if (task.status !== "guiding" || !pending || task.operation || state.reasoning || state.uncertain || pending.route !== page.route || pending.revision !== page.revision || Date.now() - pending.observedAt > 30_000 ||
                    state.actions >= page.config.maxActions || !await allowedLiveAction(tx, runtime, page, task, pending.target, pending.action))
                    throw new GeoError(409, "execution_unavailable");
                const operationId = randomUUID();
                task.operation = { id: operationId, claimedAt: Date.now(), expiresAt: Math.min(Date.now() + 8000, task.expiresAt, conversation.screenAccess.expiresAt), revision: task.revision,
                    step: task.step, page: page.id, pageRevision: page.revision, target: pending.target.id, action: pending.action.action,
                    consent: conversation.screenAccess.consent, policyRevision: page.policy.revision, state: "claimed",
                    binding: createHmac("sha256", env.JWT_SECRET).update(JSON.stringify([operationId, runtime.agent.site.id, conversation.id, conversation.owner, task.id, task.step, task.revision, page.id, page.revision, pending.target.id, pending.action.action, pending.action.value ?? null, page.policy.revision, conversation.screenAccess.consent])).digest("hex") };
                await saveLive(tx, runtime, conversation.id, task, previous.revision, false);
                return { id: task.operation.id, expiresAt: task.operation.expiresAt, action: pending.action.action, target: pending.target, expected: pending.target,
                    completion: "local_value", value: pending.action.value, live: true, highlightActionId: task.id };
            }
            let needsObservation = false;
            if (input.event === "operation_result" || input.event === "arrive" && task.operation) {
                const pending = state.pending, claim = task.operation;
                const valid = !!pending && !!claim && claim.revision === task.revision && claim.step === task.step && claim.state === "claimed" && claim.policyRevision === page.policy.revision && claim.consent === task.executionConsent && claim.expiresAt > Date.now() &&
                    (input.event === "operation_result" ? claim.id === input.operationId && input.outcome === "verified" && pending.route === page.route && pending.revision === page.revision && pending.action.action !== "navigate" :
                        pending.action.action === "navigate" && pending.target.destination === page.route);
                if (!valid) {
                    state.uncertain = true;
                    task.status = "paused";
                    state.instruction = "The last action could not be verified. Inspect it manually; Geo will not retry.";
                    delete task.operation;
                    delete state.pending;
                    delete state.queue;
                }
                else {
                    appendLiveReceipt(task, pending);
                    needsObservation = true;
                    task.status = "guiding";
                }
            }
            else if (input.event === "continue" && state.review && !task.operation) {
                task.status = "completed";
                state.instruction = "You confirmed the final outcome.";
                delete state.review;
            }
            else if (input.event === "clarify") {
                if (!state.clarification || input.clarificationId !== task.id + ":" + task.revision || task.operation)
                    throw new GeoError(409, "clarification_unavailable");
                if (input.choice !== "visitor" || !input.value?.trim() || state.answers.length >= 5) {
                    task.status = "paused";
                    state.instruction = "Please take control to provide the necessary information.";
                }
                else {
                    state.answers.push(input.value.trim());
                    task.status = "guiding";
                    needsObservation = true;
                }
                delete state.clarification;
            }
            else if (input.event === "accept" || input.event === "resume" || input.event === "arrive") {
                if (state.uncertain || task.operation || state.reasoning) {
                    task.status = "paused";
                    state.uncertain = true;
                    state.instruction = "Inspect the interrupted action before starting another task.";
                }
                else {
                    task.status = "guiding";
                    delete state.pending;
                    delete state.queue;
                    needsObservation = true;
                }
            }
            else if (input.event === "extend") {
                if (task.status !== "guiding" || task.operation || state.pending || state.reasoning || state.uncertain || state.review || state.clarification)
                    throw new GeoError(409, "task_conflict");
                const access = conversation.screenAccess;
                const bytes = Buffer.byteLength(JSON.stringify(input.screen ?? null));
                const snapshot = bytes <= 32000 ? materializeLiveSnapshot(input.screen, access.liveObservation?.taskId === task.id ? access.liveObservation.snapshot : undefined) : undefined;
                if (!snapshot ||
                    snapshot.page !== page.route || snapshot.revision !== page.revision || access.pageId !== page.id || access.revision !== page.revision ||
                    access.ticket !== snapshot.ticket || access.requestId !== input.requestId || (access.ticketExpiresAt ?? 0) <= Date.now() ||
                    snapshot.capturedAt < Date.now() - SCREEN_TICKET_MS || snapshot.capturedAt > Date.now() + 1000)
                    throw new GeoError(409, "screen_changed");
                const consumed = await tx.update(conversations).set({ screenAccess: { consent: access.consent, scope: "site", pageId: page.id, revision: page.revision, expiresAt: access.expiresAt, liveObservation: { taskId: task.id, snapshot } } })
                    .where(and(eq(conversations.id, conversation.id), sql `json_extract(${conversations.screenAccess}, '$.ticket') = ${access.ticket}`)).returning({ id: conversations.id });
                if (!consumed.length)
                    throw new GeoError(409, "screen_changed");
                state.observations = (state.observations ?? 0) + 1;
                state.observationBytes = (state.observationBytes ?? 0) + bytes;
                if (input.screen && typeof input.screen === "object" && "base" in input.screen)
                    state.deltaObservations = (state.deltaObservations ?? 0) + 1;
                if (snapshot.complete && verifiedLiveGoal(task.request ?? task.goal, state, snapshot)) {
                    task.status = "completed";
                    state.instruction = "The requested page was reached and verified.";
                }
                else if (!snapshot.complete || !liveActionBudget(state, page.config)) {
                    task.status = "blocked";
                    state.instruction = !snapshot.complete ? "The live interface is incomplete; Geo cannot safely resolve targets." : "The task budget was reached. Review the progress and take control.";
                }
                else {
                    const queued = state.queue?.length && state.queueFingerprint === liveInterfaceFingerprint(snapshot) ? state.queue.shift() : undefined;
                    if (!queued) {
                        delete state.queue;
                        delete state.queueFingerprint;
                    }
                    if (queued) {
                        const matches = snapshot.controls.filter(c => targetIdentity(c) === targetIdentity(queued.target));
                        if (matches.length === 1 && await prepareLiveAction(tx, runtime, page, task, snapshot, { ...queued.action, target: matches[0].id }, matches[0])) {
                            await saveLive(tx, runtime, conversation.id, task, previous.revision);
                            return livePresentation(task, conversation, page);
                        }
                        delete state.queue;
                        delete state.queueFingerprint;
                    }
                    const direct = directLiveNavigation(task.request ?? task.goal, snapshot);
                    if (direct && await prepareLiveAction(tx, runtime, page, task, snapshot, { action: "navigate", target: direct.id }, direct)) {
                        await saveLive(tx, runtime, conversation.id, task, previous.revision);
                        return livePresentation(task, conversation, page);
                    }
                    if (!liveBudget(state, page.config)) {
                        task.status = "blocked";
                        state.instruction = "Geo reached its model-call budget.";
                    }
                    else if (!provider) {
                        task.status = "blocked";
                        state.instruction = "Live reasoning is unavailable.";
                    }
                    else {
                        const usageDay = day(new Date());
                        const [available] = await tx.insert(usage).values({ siteId: runtime.agent.site.id, day: usageDay, tokens: RESERVATION })
                            .onConflictDoUpdate({ target: [usage.siteId, usage.day], set: { tokens: sql `${usage.tokens} + ${RESERVATION}` }, setWhere: lte(usage.tokens, env.GEO_AGENT_DAILY_TOKEN_LIMIT - RESERVATION) }).returning({ tokens: usage.tokens });
                        if (!available) {
                            task.status = "blocked";
                            state.instruction = "Geo reached its reasoning budget.";
                        }
                        else {
                            const marker = randomUUID();
                            state.reasoning = marker;
                            state.modelCalls++;
                            await saveLive(tx, runtime, conversation.id, task, previous.revision);
                            return { liveReason: { runtime, conversationId: conversation.id, task, marker, page, snapshot, consent: access.consent, usageDay } };
                        }
                    }
                }
            }
            else
                throw new GeoError(409, "task_conflict");
            await saveLive(tx, runtime, conversation.id, task, previous.revision);
            const view = livePresentation(task, conversation, page, needsObservation && task.status === "guiding");
            // Issue the next one-use ticket in the same transaction that verified
            // the previous action. No new action is dispatched or authorized here.
            if (needsObservation && task.status === "guiding" && input.event === "operation_result" && input.nextObservationRequestId)
                return { ...view, observationTicket: await issueLiveObservationTicket(tx, conversation, page, input.nextObservationRequestId) };
            return view;
        }
        async function finishLiveReason(request, lease, url, identityToken) {
            const { runtime, conversationId, task, marker, page, snapshot, usageDay } = lease;
            let result;
            let knowledgeCache = task.live.knowledgeCache;
            let retrievalMs = 0, modelMs = 0;
            try {
                if (provider) {
                    const signal = AbortSignal.timeout(20_000);
                    // Use the existing scoped, public knowledge retrieval; no parallel index.
                    const scope = { ...scopeOf(runtime), sourceIds: runtime.agent.definition.geoAgent.sourceIds };
                    let snippets = [];
                    const retrievalStart = performance.now();
                    if (scope.sourceIds.length) {
                        const revision = await knowledgeRevisionKey(db, scope);
                        const objective = task.request ?? task.goal;
                        const terms = queryTerms(objective);
                        const relevant = snapshot.controls.filter(c => c.role === "heading" || c.parentLabel && [...terms].some(term => c.parentLabel.toLowerCase().includes(term))).map(c => c.parentLabel ?? c.label);
                        const contextLabels = [...new Set(relevant)].slice(0, 3);
                        const context = createHash("sha256").update(JSON.stringify([snapshot.page, contextLabels, task.live.answers.length])).digest("hex");
                        // Keep full paragraphs/numbered procedural chunks where possible;
                        // do not cut a sentence halfway through an instruction.
                        const excerpts = (matches) => {
                            let remaining = 3200;
                            return matches.flatMap(item => {
                                const title = item.heading ?? item.title;
                                let text = item.content;
                                if (text.length + title.length + 2 > remaining) {
                                    const paragraphs = text.split(/\n\s*\n/);
                                    text = paragraphs.filter(paragraph => paragraph.length + title.length + 2 <= remaining && [...terms].some(term => paragraph.toLowerCase().includes(term))).join("\n\n");
                                }
                                const excerpt = title + "\n" + text;
                                if (!text || excerpt.length > remaining)
                                    return [];
                                remaining -= excerpt.length;
                                return [excerpt];
                            });
                        };
                        if (knowledgeCache?.revision === revision && knowledgeCache.context === context) {
                            const current = await currentKnowledgeMatches(db, scope, knowledgeCache.chunks);
                            snippets = excerpts(current);
                        }
                        else {
                            const embeddings = requestEmbeddings(embedder, signal);
                            const pageContext = snapshot.page.replace(/[/-]/g, " ").trim();
                            const question = [objective, pageContext, ...contextLabels].filter(Boolean).join(" — ");
                            const knowledge = await retrieveGeoKnowledge(db, embeddings.embedder, { ...scope, publicOnly: true, question, topK: 3, signal }, false, () => { }).catch(() => undefined);
                            snippets = excerpts(knowledge?.matches ?? []);
                            knowledgeCache = knowledge ? { revision, context, chunks: knowledge.matches.map(item => item.chunkId) } : undefined;
                        }
                    }
                    retrievalMs = performance.now() - retrievalStart;
                    const modelStart = performance.now();
                    result = await reasonLive(provider, task.request ?? task.goal, task.live, snapshot, snippets, signal, page.config);
                    modelMs = performance.now() - modelStart;
                }
            }
            catch { /* uncertain reasoning is not an authorization */ }
            // Settle the reserved usage even if the task was cancelled or access
            // was revoked while the provider was responding.
            await db.update(usage).set({ tokens: sql `max(0, ${usage.tokens}-${RESERVATION}+${result?.usage.totalTokens ?? RESERVATION})` }).where(and(eq(usage.siteId, runtime.agent.site.id), eq(usage.day, usageDay)));
            return runEntitlementTransaction(db, async (tx) => {
                const freshRuntime = await authorize(request, false, tx);
                verifyFreshIdentity(freshRuntime, identityToken);
                const conversation = await loadConversation(tx, freshRuntime, conversationId);
                const fresh = conversation.adaptiveTask;
                const current = await currentLivePage(tx, freshRuntime, url);
                if (!fresh?.live || fresh.id !== task.id || fresh.revision !== task.revision || fresh.live.reasoning !== marker || !current || current.revision !== page.revision ||
                    !liveConsent(conversation, fresh, current) || conversation.screenAccess?.consent !== lease.consent || taskStatus(fresh) !== "guiding")
                    throw new GeoError(409, "task_revision_changed");
                const state = fresh.live;
                delete state.reasoning;
                state.knowledgeCache = knowledgeCache;
                state.promptTokens += result?.usage.promptTokens ?? 0;
                state.completionTokens += result?.usage.completionTokens ?? 0;
                state.cachedPromptTokens = (state.cachedPromptTokens ?? 0) + (result?.usage.cachedPromptTokens ?? 0);
                state.retrievalMs = (state.retrievalMs ?? 0) + retrievalMs;
                state.modelMs = (state.modelMs ?? 0) + modelMs;
                state.contextAssemblyMs = (state.contextAssemblyMs ?? 0) + (result?.contextAssemblyMs ?? 0);
                const choice = result?.decision;
                if (choice?.kind === "act") {
                    const action = choice.actions[0], target = snapshot.controls.find(c => c.id === action.target);
                    if (target && await prepareLiveAction(tx, freshRuntime, current, fresh, snapshot, action, target)) {
                        // Only independent draft value operations may be batched. Each is rebound
                        // against a new ticketed snapshot and authorized again before dispatch.
                        if (["type", "select"].includes(action.action) && target.form === "draft") {
                            state.queueFingerprint = liveInterfaceFingerprint(snapshot);
                            state.queue = choice.actions.slice(1).filter((next, i) => choice.actions.findIndex(item => item.target === next.target) === i + 1).flatMap(next => {
                                const control = snapshot.controls.find(c => c.id === next.target);
                                return control?.form === "draft" && control.id !== target.id && ["type", "select"].includes(next.action) ? [{ action: next, target: control }] : [];
                            });
                        }
                    }
                    else {
                        fresh.status = "blocked";
                        state.instruction = "The next action is restricted, ambiguous, repeated, or unverifiable. Please take control.";
                    }
                }
                else if (choice?.kind === "clarify" && state.answers.length < 5 && !/\b(?:password|credential|secret|token|otp|payment|card number|security code)\b/i.test(choice.question)) {
                    state.followupQuestions = (state.followupQuestions ?? 0) + 1;
                    state.clarification = choice.question.replace(/[<>]/g, "");
                    state.instruction = "Geo needs a value to continue.";
                }
                else if (choice?.kind === "finish" && state.history.length && choice.evidence.every(id => snapshot.controls.some(c => c.id === id))) {
                    state.review = true;
                    state.instruction = "The authorized steps are verified. Review the original objective and confirm only if it is satisfied.";
                }
                else {
                    fresh.status = "blocked";
                    state.instruction = "Geo cannot verify another authorized action. Please review the progress and take control.";
                }
                await saveLive(tx, freshRuntime, conversation.id, fresh, task.revision);
                return livePresentation(fresh, conversation, current);
            });
        }
        routes.post("/conversations/:conversationId/task", { config: { rateLimit: { max: 240, timeWindow: "1 minute" } } }, async (request) => {
            const { conversationId } = request.params;
            const { url } = z.object({ url: pageSchema }).parse(request.query);
            const input = taskEvent.parse(request.body);
            const prepared = await runEntitlementTransaction(db, async (tx) => {
                const runtime = await authorize(request, false, tx);
                const conversation = await loadConversation(tx, runtime, conversationId);
                verifyFreshIdentity(runtime, input.identityToken);
                const previous = conversation.adaptiveTask;
                if (conversation.guidanceRevokedAt || !previous || previous.id !== input.taskId)
                    throw new GeoError(404, "task_not_found");
                if (previous.live)
                    return handleLiveEvent(tx, runtime, conversation, previous, input, url);
                if (previous.plan.kind === "workflow" && previous.plan.location) {
                    if (input.event !== "located")
                        throw new GeoError(404, "task_not_found");
                    const page = await approvedPage(tx, runtime, url);
                    const step = previous.plan.steps[0];
                    if (!page || !step || !hasScreenAccess(conversation.screenAccess, page) || previous.expiresAt <= Date.now() ||
                        previous.status !== "guiding" && previous.status !== "completed" ||
                        !((await taskInstruction(tx, runtime, previous, page, conversation.screenAccess)).valid) ||
                        taskHighlight(runtime, previous, page, step.control).actionId !== input.actionId)
                        throw new GeoError(403, "screen_unavailable");
                    if (previous.status === "completed")
                        return { id: previous.id, revision: previous.revision, status: previous.status, instruction: "", expiresAt: previous.expiresAt };
                    if (previous.revision !== input.revision)
                        throw new GeoError(409, "task_revision_changed");
                    const task = { ...previous, revision: previous.revision + 1, status: "completed" };
                    await tx.update(conversations).set({ adaptiveTask: task }).where(conversationScope(runtime, conversation.id));
                    return { id: task.id, revision: task.revision, status: task.status, instruction: "", expiresAt: task.expiresAt };
                }
                if (input.event === "located")
                    throw new GeoError(404, "task_not_found");
                const task = structuredClone(previous);
                const status = taskStatus(task);
                if (status === "expired" || status === "completed" || status === "cancelled") {
                    return { id: task.id, revision: task.revision, status, instruction: "", expiresAt: task.expiresAt };
                }
                if (input.event === "sync") {
                    if (status === "ready")
                        throw new GeoError(409, "task_conflict");
                    const page = await approvedPage(tx, runtime, url);
                    const next = await taskInstruction(tx, runtime, task, page, conversation.screenAccess);
                    const execution = task.plan.kind === "workflow" && !!task.plan.execution;
                    const presentation = await executionPresentation(tx, runtime, task, page, conversation.screenAccess);
                    const pending = !!task.operation;
                    const step = task.plan.kind === "workflow" ? task.plan.steps[task.step] : undefined;
                    // A read-only reconciliation never repeats an observation or a claim.
                    // A claimed operation with a lost result may already have been dispatched.
                    return { id: task.id, revision: task.revision, status: pending ? "paused" : status,
                        instruction: next.instruction, step: task.step + 1, expiresAt: task.expiresAt,
                        ...(execution && { execution: true, ...presentation, automatic: false, ...(pending && { uncertain: true }) }),
                        canConfirm: !pending && (!!task.reviewPending || task.plan.kind === "document" && !task.expectedPage || (step?.completion.type === "manual" || !execution && step?.completion.type === "local_value") && !presentation.automatic && !presentation.clarification),
                        screenConsent: siteScreenConsent(conversation.screenAccess, conversation.guidanceRevokedAt),
                        highlight: !pending && status === "guiding" && page?.active.liveEnabled && next.target ? taskHighlight(runtime, task, page, next.target) : undefined,
                        screen: page?.active.liveEnabled ? { page: page.route, revision: page.revision } : undefined };
                }
                // Cancellation belongs to the authenticated task ID. A lost progression response
                // must not prevent the visitor from stopping that same, still-active task.
                const stale = input.event !== "accept" && input.event !== "cancel" && input.revision !== task.revision;
                if (stale && input.event !== "arrive")
                    throw new GeoError(409, "task_revision_changed");
                if (input.event !== "accept" && task.status === "ready") {
                    throw new GeoError(409, "task_conflict");
                }
                if (stale)
                    return { id: task.id, revision: task.revision, status, instruction: "", expiresAt: task.expiresAt, refreshRequired: true };
                const execution = task.plan.kind === "workflow" ? task.plan.execution : undefined;
                const scope = { orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id };
                const snapshot = await loadExecutionPolicy(tx, scope.orgId, scope.siteId);
                const published = execution && (execution.policy ? policyCurrent(snapshot, execution)
                    : (!snapshot || snapshot.policy.enabled) && await currentExecutionSkill(tx, scope, runtime.agent.definition.geoAgent.skillIds, execution));
                if (input.event === "accept" && execution) {
                    if (!input.executionConsent || !published)
                        throw new GeoError(403, "execution_unavailable");
                    if (status === "ready") {
                        const page = await approvedPage(tx, runtime, url);
                        if (!hasScreenAccess(conversation.screenAccess, page))
                            throw new GeoError(403, "screen_unavailable");
                        task.executionConsent = conversation.screenAccess.consent;
                    }
                }
                if (input.event === "claim_operation") {
                    const page = await approvedPage(tx, runtime, url);
                    const allowed = await executionRule(tx, runtime, task, page, conversation.screenAccess);
                    if (!allowed || taskClarification(task, allowed.view.value, allowed.rule) || !page || task.operation || (await activeVisitorGuide(tx, runtime)).length) {
                        throw new GeoError(409, "execution_unavailable");
                    }
                    const operationId = randomUUID();
                    const operation = { id: operationId, step: task.step, revision: task.revision, page: page.id, pageRevision: page.revision,
                        target: allowed.target.id, action: allowed.rule.operation, consent: conversation.screenAccess.consent,
                        ...(allowed.policyRevision && { policyRevision: allowed.policyRevision }),
                        binding: createHmac("sha256", env.JWT_SECRET).update(JSON.stringify([operationId, scope.siteId, conversation.id, conversation.owner, task.id, task.step, task.revision, page.id,
                            page.revision, allowed.target.id, allowed.rule.operation, allowed.view.value ?? null, allowed.policyRevision ?? null, conversation.screenAccess.consent])).digest("hex"),
                        state: "claimed", expiresAt: Math.min(Date.now() + 8_000, task.expiresAt, conversation.screenAccess.expiresAt) };
                    task.operation = operation;
                    delete task.pendingValue;
                    const [saved] = await tx.update(conversations).set({ adaptiveTask: task }).where(and(conversationScope(runtime, conversation.id), sql `json_extract(${conversations.adaptiveTask}, '$.id') = ${task.id}`, sql `json_extract(${conversations.adaptiveTask}, '$.revision') = ${task.revision}`, sql `json_extract(${conversations.adaptiveTask}, '$.operation') IS NULL`)).returning({ id: conversations.id });
                    if (!saved)
                        throw new GeoError(409, "operation_already_claimed");
                    return { ...allowed.view, id: operation.id, expiresAt: operation.expiresAt, action: operation.action,
                        highlightActionId: taskHighlight(runtime, task, page, allowed.target.id).actionId };
                }
                if (input.event === "clarify") {
                    const page = await approvedPage(tx, runtime, url);
                    const allowed = await executionRule(tx, runtime, task, page, conversation.screenAccess);
                    const clarification = allowed && taskClarification(task, allowed.view.value, allowed.rule);
                    if (!clarification || clarification.id !== input.clarificationId || task.operation || task.plan.kind !== "workflow") {
                        throw new GeoError(409, "clarification_unavailable");
                    }
                    const step = task.plan.steps[task.step];
                    if (input.choice !== "visitor" && input.value !== undefined)
                        throw new GeoError(400, "invalid_visitor_value");
                    if (input.choice === "visitor") {
                        if (!allowed || !validVisitorValue(allowed.rule, input.value))
                            throw new GeoError(400, "invalid_visitor_value");
                        task.pendingValue = { step: task.step, target: step.control, pageRevision: step.revision, consent: task.executionConsent, value: input.value };
                    }
                    else if (input.choice === "approved" && (needsVisitorValue(allowed.rule) || input.value !== undefined)) {
                        throw new GeoError(400, "invalid_visitor_value");
                    }
                    else if (input.choice === "manual") {
                        delete task.pendingValue;
                        step.completion = { type: "manual" };
                    }
                    delete step.confirmValue;
                }
                const operation = task.operation;
                // Revalidate the source control even after cross-page arrival. Never
                // accept an outcome from a stale policy or changed interface revision.
                const source = operation && (await tx.select().from(interfacePages).where(and(eq(interfacePages.id, operation.page), eq(interfacePages.orgId, scope.orgId), eq(interfacePages.siteId, scope.siteId), eq(interfacePages.enabled, true), eq(interfacePages.archived, false))).limit(1))[0];
                const sourceTarget = source?.active?.elements.find(target => target.id === operation?.target);
                const policyStillCurrent = !operation || operation.policyRevision === snapshot?.revision;
                const sourceCurrent = !!source && !!sourceTarget && sourceTarget.readable && canHighlight(sourceTarget) && !!source.active?.liveEnabled && pageStatus(source) === "ready" && source.revision === operation?.pageRevision &&
                    !deniedByPolicy(snapshot, scope.siteId, { id: source.id, route: source.route, revision: source.revision }, sourceTarget);
                const operationCurrent = policyStillCurrent && sourceCurrent && !!operation && operation.state === "claimed" && operation.step === task.step &&
                    operation.revision === task.revision && operation.expiresAt > Date.now() && !!published && task.executionConsent === operation.consent
                    && operation.consent === conversation.screenAccess?.consent;
                if (input.event === "operation_result" && (!operation || operation.id !== input.operationId || operation.step !== task.step)) {
                    throw new GeoError(409, "operation_unavailable");
                }
                if (input.event === "observe" && (operation || input.operationId) &&
                    (!operationCurrent || operation?.id !== input.operationId || operation.action !== "click"))
                    throw new GeoError(409, "operation_unavailable");
                if (operation && (input.event === "pause" || input.event === "resume" || input.event === "operation_result" && input.outcome === "unknown")) {
                    operation.state = "unknown";
                }
                const routeStart = input.event === "accept" && status === "ready" && task.plan.kind !== "document" ? task.plan.steps[0] : undefined;
                if (input.event === "take_control" && task.plan.kind === "workflow" && task.plan.execution) {
                    delete task.executionConsent;
                    delete task.pendingValue;
                    delete task.operation;
                    delete task.plan.execution;
                    for (const step of task.plan.steps) {
                        if (step.completion.type === "local_value")
                            step.completion = { type: "manual" };
                    }
                    task.status = "guiding";
                }
                if (input.event === "cancel") {
                    task.status = "cancelled";
                    delete task.pendingValue;
                }
                else if (input.event === "pause") {
                    task.status = "paused";
                    delete task.pendingValue;
                }
                else if (input.event === "accept" && task.status === "ready" || input.event === "resume")
                    task.status = "guiding";
                if (task.operation?.state === "unknown" && task.status !== "cancelled")
                    task.status = "paused";
                if (execution && !published && task.status === "guiding" && input.event !== "take_control")
                    task.status = "paused";
                const priorStep = task.step;
                let instruction = "";
                let element;
                let reason;
                let page = null;
                let observed;
                let needsObservation = false;
                let claim;
                if (task.status === "guiding" || task.status === "blocked") {
                    if ((await activeVisitorGuide(tx, runtime)).length)
                        throw new GeoError(409, "guidance_already_active");
                    page = await approvedPage(tx, runtime, url);
                    if (routeStart) {
                        if (!page || routeStart.page !== page.id || routeStart.revision !== page.revision) {
                            throw new GeoError(409, "task_route_changed");
                        }
                        if (page.active.liveEnabled && !hasScreenAccess(conversation.screenAccess, page)) {
                            throw new GeoError(403, "screen_unavailable");
                        }
                    }
                    const plan = task.plan;
                    if (plan.kind === "document") {
                        let followedLink = false;
                        if (task.status === "guiding" && !task.expectedPage && input.event === "arrive" && input.activation && page &&
                            hasScreenAccess(conversation.screenAccess, page) && new URL(input.activation.source).origin === runtime.agent.origin) {
                            const source = await approvedPage(tx, runtime, input.activation.source);
                            if (source && source.id !== page.id && hasScreenAccess(conversation.screenAccess, source)) {
                                const prior = await taskInstruction(tx, runtime, task, source);
                                followedLink = !!prior.canFollowClick && !!prior.target &&
                                    taskHighlight(runtime, task, source, prior.target).actionId === input.activation.actionId;
                            }
                        }
                        if (task.status === "guiding" && (followedLink || input.event === "continue" && !task.expectedPage ||
                            (input.event === "arrive" || input.event === "continue") && page && task.expectedPage === page.id))
                            task.step++;
                    }
                    else if (plan.kind === "workflow") {
                        const step = plan.steps[task.step];
                        if (task.status === "guiding" && step) {
                            const current = await taskInstruction(tx, runtime, task, page, conversation.screenAccess);
                            if (step.completion.type === "review_arrival" && input.event === "arrive" && page?.id === step.completion.destination &&
                                page.revision === step.completion.destinationRevision && hasScreenAccess(conversation.screenAccess, page) && !operation)
                                task.step++;
                            else if (step.completion.type === "route" && input.event === "arrive" && page?.id === task.expectedPage &&
                                (!operation || operationCurrent && operation.action === "navigate" && hasScreenAccess(conversation.screenAccess, page)))
                                task.step++;
                            else if (current.valid && page && step.completion.type === "local_value" && input.event === "operation_result" &&
                                operationCurrent && operation.page === page.id && operation.pageRevision === page.revision &&
                                (operation.action === "type" || operation.action === "select") && hasScreenAccess(conversation.screenAccess, page) &&
                                input.outcome === "verified")
                                task.step++;
                            else if (current.valid && (step.completion.type === "manual" || step.completion.type === "local_value" && !plan.execution && !step.confirmValue && !operation) && input.event === "continue")
                                task.step++;
                            else if (current.valid && page && ["visible", "selected", "expanded", "observe", "reviewed_value", "visitor_value"].includes(step.completion.type) && input.event === "observe" &&
                                input.actionId === taskHighlight(runtime, task, page, step.control).actionId && hasScreenAccess(conversation.screenAccess, page)) {
                                const expectedValue = await reviewedGuideValue(tx, runtime, task, page);
                                observed = await consumeScreen(tx, conversation, input.screen, page, input.requestId, Date.now(), task.request ?? task.goal, expectedValue);
                                // A model explicitly chose a source-backed hidden successor.
                                // Advance without reasoning only when the fresh screen proves
                                // that exact dependency, not merely a semantically similar label.
                                if (observed && step.completion.type === "observe" && step.pendingReveal && plan.steps.length < 10) {
                                    const pending = step.pendingReveal;
                                    const parent = conversation.screenAccess?.discovery?.grounding?.[step.control];
                                    const candidates = observed.discovered.filter(item => item.label === pending.label && item.role === pending.role &&
                                        !currentDiscovered(conversation.screenAccess, page).some(prior => prior.id === item.id) &&
                                        observed.grounding[item.id]?.action === pending.action &&
                                        verifiedReveal(parent, observed.grounding[item.id], item.role));
                                    if (candidates.length === 1 && parent && await currentPublicChunk(tx, {
                                        orgId: runtime.agent.site.orgId, siteId: runtime.agent.site.id, sourceIds: runtime.agent.definition.geoAgent.sourceIds,
                                    }, parent.chunk)) {
                                        const child = candidates[0];
                                        plan.steps.push({ page: page.id, revision: page.revision, control: child.id, knowledge: parent.chunk,
                                            temporary: { label: child.label, role: child.role, container: child.container, selectors: child.selectors },
                                            instruction: `Use “${child.label}” on ${page.name}.`, completion: { type: pending.completion } });
                                        plan.partial = pending.completion === "observe";
                                    }
                                }
                                if (observed && (step.completion.type === "observe" ||
                                    (step.completion.type === "reviewed_value" || step.completion.type === "visitor_value") && !!expectedValue && observed.elements.some(item => item.id === step.control && item.valueMatched === true) ||
                                    step.completion.type === "visible" && observed.elements.some(item => item.id === step.completion.target && item.enabled !== false) ||
                                    step.completion.type === "selected" && observed.elements.some(item => item.id === step.control && item.selected === true) ||
                                    step.completion.type === "expanded" && observed.elements.some(item => item.id === step.control && item.expanded === true)))
                                    task.step++;
                            }
                        }
                    }
                    else if (!stale && page?.id === plan.destination) {
                        task.status = "completed";
                        instruction = "You reached the requested page.";
                    }
                    else if (!stale && page?.id === plan.steps[task.step]?.destination) {
                        task.step++;
                    }
                    if (task.operation && operation && task.step === priorStep && ["arrive", "observe", "operation_result"].includes(input.event)) {
                        operation.state = "unknown";
                        task.status = "paused";
                        reason = "Geo could not verify the interaction. Take control to inspect the result.";
                    }
                    if (task.status !== "completed" && task.status !== "paused") {
                        // An unregistered outgoing link may lead to an approved page, but that
                        // arrival is not evidence that the original objective was achieved.
                        // For a final unresolved link offer explicit human review rather than
                        // routing the visitor back to the old page or claiming completion.
                        if (input.event === "arrive" && page && plan.kind === "workflow" && plan.partial && !plan.execution &&
                            task.step === plan.steps.length - 1 && plan.steps[task.step]?.completion.type === "observe" &&
                            plan.steps[task.step].page !== page.id && hasScreenAccess(conversation.screenAccess, page)) {
                            const pending = plan.steps[task.step];
                            const catalog = await taskPages(tx, runtime, page.route, [pending.page]);
                            const source = catalog.find(item => item.id === pending.page && item.revision === pending.revision);
                            if (source?.definition.elements.some(control => control.id === pending.control && control.role === "link" && !control.destination)) {
                                plan.partial = false;
                                plan.review = { page: page.id, revision: page.revision,
                                    instruction: `Review this page for your original request: ${task.goal}. Confirm only if the goal is satisfied; otherwise cancel.` };
                                task.step = plan.steps.length;
                            }
                        }
                        let next = await taskInstruction(tx, runtime, task, page, observed ? (await loadConversation(tx, runtime, conversationId)).screenAccess : conversation.screenAccess);
                        if (routeStart && !next.valid)
                            throw new GeoError(409, "task_route_changed");
                        if (!stale && !next.valid && page && plan.kind === "route") {
                            const graph = buildNavigationGraph(await taskPages(tx, runtime, page.route));
                            const steps = shortestPaths(graph, page.id).get(plan.destination);
                            if (steps?.length) {
                                task.plan = graphPlan({ schemaVersion: 1, destination: steps.at(-1).to, steps });
                                task.step = 0;
                                next = await taskInstruction(tx, runtime, task, page);
                                reason = "Route updated for your current page.";
                            }
                        }
                        if (!next.valid && page && plan.kind === "workflow" && plan.steps[task.step]?.page !== page.id) {
                            const pending = plan.steps[task.step];
                            const graph = pending && buildNavigationGraph(await taskPages(tx, runtime, page.route));
                            const detour = graph && shortestPaths(graph, page.id).get(pending.page);
                            const visited = new Set(plan.steps.slice(0, task.step).map(step => step.page));
                            if (pending?.completion.type !== "observe" && pending?.completion.type !== "review_arrival" && detour?.length &&
                                !detour.some(edge => visited.has(edge.to.id)) && detour.at(-1)?.to.revision === pending.revision && plan.steps.length + detour.length <= 10) {
                                const inserted = detour.map(edge => ({ page: edge.from.id, revision: edge.from.revision,
                                    control: edge.control.id, instruction: `Select “${edge.control.label}” to open ${edge.to.name}.`,
                                    completion: { type: "route", destination: edge.to.id } }));
                                plan.steps.splice(task.step, 0, ...inserted);
                                next = await taskInstruction(tx, runtime, task, page);
                                reason = "Route updated for your current page.";
                            }
                        }
                        // A discovery lease may expire while a visitor pauses. Re-observe the
                        // same documented identity, never carry forward a stale element ID.
                        const pendingStep = plan.kind === "workflow" ? plan.steps[task.step] : undefined;
                        if (!next.valid && pendingStep?.temporary && pendingStep.knowledge && page &&
                            pendingStep.page === page.id && pendingStep.revision === page.revision &&
                            hasScreenAccess(conversation.screenAccess, page) && ["resume", "arrive", "extend"].includes(input.event)) {
                            if (input.event === "extend") {
                                const fresh = await consumeScreen(tx, conversation, input.screen, page, input.requestId, Date.now(), task.request ?? task.goal);
                                const identity = pendingStep.temporary;
                                const rebound = fresh?.discovered.filter(item => item.label === identity.label && item.role === identity.role &&
                                    item.container === identity.container && JSON.stringify(item.selectors) === JSON.stringify(identity.selectors) &&
                                    fresh.grounding[item.id]?.chunk === pendingStep.knowledge);
                                if (rebound?.length === 1) {
                                    pendingStep.control = rebound[0].id;
                                    next = await taskInstruction(tx, runtime, task, page, (await loadConversation(tx, runtime, conversationId)).screenAccess);
                                }
                            }
                            else
                                needsObservation = true;
                        }
                        if (!stale)
                            task.expectedPage = next.expected;
                        if (!next.valid) {
                            task.status = "blocked";
                            reason = plan.kind === "document" && !next.partial ? "The approved procedure is no longer available."
                                : "This page has no verified next step toward your goal.";
                        }
                        else if (next.done) {
                            if (plan.kind === "workflow" && plan.partial) {
                                task.status = "blocked";
                                instruction = "Checking the next verified step.";
                                const pending = task.extension?.pending && (task.extension.until ?? 0) > Date.now();
                                const attempts = task.extension?.attempts ?? 0;
                                if (page && hasScreenAccess(conversation.screenAccess, page) && !pending && attempts < 3 && plan.steps.length < 10) {
                                    if (input.event === "extend")
                                        observed = await consumeScreen(tx, conversation, input.screen, page, input.requestId, Date.now(), task.request ?? task.goal);
                                    if (observed && conversation.screenAccess) {
                                        const usageDay = day(new Date());
                                        const [available] = await tx.insert(usage).values({ siteId: runtime.agent.site.id, day: usageDay, tokens: RESERVATION })
                                            .onConflictDoUpdate({ target: [usage.siteId, usage.day], set: { tokens: sql `${usage.tokens} + ${RESERVATION}` },
                                            setWhere: lte(usage.tokens, env.GEO_AGENT_DAILY_TOKEN_LIMIT - RESERVATION) }).returning({ tokens: usage.tokens });
                                        if (available) {
                                            const marker = randomUUID();
                                            task.extension = { attempts: attempts + 1, pending: marker, until: Date.now() + TIMEOUT };
                                            claim = { marker, task, runtime, page, consent: conversation.screenAccess.consent, observed, usageDay };
                                        }
                                        else
                                            reason = "Geo reached its daily reasoning limit.";
                                    }
                                    else if (input.event !== "extend")
                                        needsObservation = true;
                                    else
                                        reason = "The current interface could not be verified.";
                                }
                                else
                                    reason = pending ? "Geo is checking the next step." : attempts >= 3 || plan.steps.length >= 10
                                        ? "Geo reached the bounded workflow planning limit." : "Screen access or approved interface knowledge is unavailable.";
                                if (!claim && !needsObservation)
                                    instruction = reason ?? "No verified next step is available.";
                            }
                            else if (plan.kind === "workflow" && plan.review) {
                                const review = plan.review;
                                if (review.page && (page?.id !== review.page || page.revision !== review.revision) || !hasScreenAccess(conversation.screenAccess, page)) {
                                    task.status = "blocked";
                                    instruction = "The review page could not be verified. Return to the review page.";
                                }
                                else if (task.reviewPending && input.event === "continue") {
                                    delete task.reviewPending;
                                    task.status = "completed";
                                    instruction = "You confirmed the final review.";
                                }
                                else {
                                    task.reviewPending = true;
                                    task.status = "guiding";
                                    instruction = review.instruction;
                                }
                            }
                            else {
                                task.status = "completed";
                                instruction = plan.kind === "workflow" ? (plan.steps.at(-1)?.completion.type === "route" ? "You reached the requested page." : plan.execution ? "The approved steps were verified." : "The verified guidance steps have ended.") : "You confirmed the documented steps.";
                            }
                        }
                        else {
                            task.status = "guiding";
                            instruction = next.instruction;
                            element = next.target;
                        }
                    }
                }
                if (task.step !== priorStep) {
                    delete task.operation;
                    delete task.pendingValue;
                }
                if (!stale && JSON.stringify(task) !== JSON.stringify(previous)) {
                    task.revision++;
                    const [updated] = await tx.update(conversations).set({ adaptiveTask: task }).where(and(conversationScope(runtime, conversation.id), sql `json_extract(${conversations.adaptiveTask}, '$.revision') = ${previous.revision}`, sql `json_extract(${conversations.adaptiveTask}, '$.id') = ${previous.id}`)).returning({ id: conversations.id });
                    if (!updated)
                        throw new GeoError(409, "task_revision_changed");
                }
                const presentation = await executionPresentation(tx, runtime, task, page, conversation.screenAccess);
                return { id: task.id, revision: task.revision, status: task.status, instruction, reason, step: task.step + 1, expiresAt: task.expiresAt,
                    ...(task.plan.kind === "workflow" && task.plan.execution && { execution: true, ...presentation, ...(task.operation?.state === "unknown" && { uncertain: true }) }),
                    canConfirm: !!task.reviewPending || task.plan.kind === "document" && !task.expectedPage ||
                        task.plan.kind === "workflow" && (task.plan.steps[task.step]?.completion.type === "manual" || !task.plan.execution && task.plan.steps[task.step]?.completion.type === "local_value") && !presentation.automatic && !presentation.clarification,
                    ...(needsObservation && { needsObservation: true }), ...(claim && { claim }),
                    screenConsent: siteScreenConsent(conversation.screenAccess, conversation.guidanceRevokedAt),
                    highlight: !stale && page?.active.liveEnabled && element ? taskHighlight(runtime, task, page, element) : undefined,
                    screen: page?.active.liveEnabled ? { page: page.route, revision: page.revision } : undefined };
            });
            if ("liveReason" in prepared && prepared.liveReason)
                return finishLiveReason(request, prepared.liveReason, url, input.identityToken);
            if (!("claim" in prepared) || !prepared.claim)
                return prepared;
            const { claim, ...view } = prepared;
            const { runtime, page, task, observed, marker, consent, usageDay } = claim;
            const agent = runtime.agent;
            const signal = AbortSignal.timeout(TIMEOUT);
            const stillCurrent = async (connection) => {
                const fresh = await loadConversation(connection, runtime, conversationId);
                const current = await approvedPage(connection, runtime, url);
                return !fresh.guidanceRevokedAt && fresh.adaptiveTask?.id === task.id && fresh.adaptiveTask.revision === task.revision &&
                    fresh.adaptiveTask.extension?.pending === marker && taskStatus(fresh.adaptiveTask) === "blocked" &&
                    fresh.screenAccess?.consent === consent && current?.id === page.id && current.revision === page.revision &&
                    hasScreenAccess(fresh.screenAccess, current);
            };
            let result;
            try {
                if (await stillCurrent(db)) {
                    const attemptedSteps = task.plan.kind === "workflow" ? task.plan.steps.slice(0, task.step).map(step => step.instruction.slice(0, 160)) : [];
                    result = await answerFromKnowledge({ db, scope: { orgId: agent.site.orgId, siteId: agent.site.id }, config: agent.definition.geoAgent,
                        provider, embedder, question: task.goal, groundingObjective: task.request ?? task.goal, trustedContext: observed.trustedContext, history: [], signal, onDelta() { },
                        continuation: { attemptedSteps, remainingObjective: task.goal,
                            execution: task.plan.kind === "workflow" && task.executionConsent ? task.plan.execution : undefined },
                        page: { ...page, definition: { ...page.active, elements: [...page.active.elements, ...observed.discovered] },
                            discoveredIds: new Set(observed.discovered.map(element => element.id)), grounding: observed.grounding },
                        navigation: async () => buildNavigationGraph(await taskPages(db, runtime, page.route)),
                        screen: { available: page.active.liveEnabled, consent: true, observation: observed, observedAt: Date.now(), current: () => stillCurrent(db) },
                        access: { origin: agent.origin, pageUrl: url, siteName: agent.site.domain ?? undefined, verifiedIdentity: runtime.claims.identity,
                            permitted: true, canStart: true },
                    });
                }
            }
            catch { /* The task stays resumable on reasoning failure. */ }
            return runEntitlementTransaction(db, async (tx) => {
                await tx.update(usage).set({ tokens: sql `max(0, ${usage.tokens} - ${RESERVATION} + ${result?.tokens ?? RESERVATION})` })
                    .where(and(eq(usage.siteId, agent.site.id), eq(usage.day, usageDay)));
                const freshRuntime = await authorize(request, false, tx).catch(() => null);
                let identityCurrent = false;
                if (freshRuntime) {
                    try {
                        verifyFreshIdentity(freshRuntime, input.identityToken);
                        identityCurrent = true;
                    }
                    catch { /* Identity expired during reasoning. */ }
                }
                if (!identityCurrent || !await stillCurrent(tx).catch(() => false) || (await activeVisitorGuide(tx, runtime)).length) {
                    task.extension = { attempts: task.extension.attempts };
                    const revision = task.revision++;
                    await tx.update(conversations).set({ adaptiveTask: task }).where(and(conversationScope(runtime, conversationId), sql `json_extract(${conversations.adaptiveTask}, '$.id') = ${task.id}`, sql `json_extract(${conversations.adaptiveTask}, '$.revision') = ${revision}`, sql `json_extract(${conversations.adaptiveTask}, '$.extension.pending') = ${marker}`));
                    return { ...view, revision: task.revision, status: "blocked", instruction: "Guidance changed or access ended.",
                        highlight: undefined, screen: undefined, screenConsent: undefined };
                }
                const planned = result?.taskPlan;
                let steps = planned?.kind === "workflow" && !planned.location ? planned.steps : [];
                if (planned?.kind === "route")
                    steps = planned.steps.map(step => ({ page: step.page, revision: step.revision,
                        control: step.control, instruction: "Follow the highlighted navigation link.", completion: { type: "route", destination: step.destination } }));
                const prior = task.plan.kind === "workflow" ? task.plan : undefined;
                const repeats = steps.some(step => prior?.steps.some(previous => previous.page === step.page && previous.control === step.control));
                let next;
                if (prior && steps.length && !repeats && prior.steps.length + steps.length <= 10) {
                    const candidate = { ...task, plan: { kind: "workflow", steps: [...prior.steps, ...steps],
                            ...(prior.execution && { execution: prior.execution }), ...(planned?.kind === "workflow" && planned.review && { review: planned.review }), partial: planned?.kind === "route" || planned?.kind === "workflow" && planned.partial }, status: "guiding" };
                    const verified = await taskInstruction(tx, runtime, candidate, page, (await loadConversation(tx, runtime, conversationId)).screenAccess);
                    if (verified.valid && verified.target) {
                        task.plan = candidate.plan;
                        task.status = "guiding";
                        task.expectedPage = verified.expected;
                        next = verified;
                    }
                }
                task.extension = { attempts: task.extension.attempts };
                const revision = task.revision++;
                const [saved] = await tx.update(conversations).set({ adaptiveTask: task }).where(and(conversationScope(runtime, conversationId), sql `json_extract(${conversations.adaptiveTask}, '$.id') = ${task.id}`, sql `json_extract(${conversations.adaptiveTask}, '$.revision') = ${revision}`)).returning({ id: conversations.id });
                if (!saved)
                    throw new GeoError(409, "task_revision_changed");
                const presentation = next && task.executionConsent
                    ? await executionPresentation(tx, runtime, task, page, (await loadConversation(tx, runtime, conversationId)).screenAccess)
                    : { automatic: false };
                return { ...view, ...presentation, revision: task.revision, status: task.status, instruction: next?.instruction ?? "I couldn’t verify the next step toward your objective.",
                    reason: next ? undefined : "Guidance is paused until a verified next step is available.",
                    canConfirm: task.plan.kind === "workflow" && (task.plan.steps[task.step]?.completion.type === "manual" || !task.plan.execution && task.plan.steps[task.step]?.completion.type === "local_value") && !presentation.automatic && !presentation.clarification,
                    highlight: next?.target ? taskHighlight(runtime, task, page, next.target) : undefined };
            });
        });
        const highlightPath = "/conversations/:conversationId/highlight";
        routes.post(highlightPath, { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request) => {
            const { conversationId } = request.params;
            const { url } = z.object({ url: pageSchema }).parse(request.query);
            const input = z.object({ actionId: z.uuid(), consent: z.uuid(), identityToken: z.string().max(5000).optional() }).strict().parse(request.body);
            return runEntitlementTransaction(db, async (tx) => {
                const runtime = await authorize(request, false, tx);
                const conversation = await loadConversation(tx, runtime, conversationId);
                verifyFreshIdentity(runtime, input.identityToken);
                const page = !conversation.guidanceRevokedAt && await approvedPage(tx, runtime, url);
                const access = conversation.screenAccess;
                if (!page || !access || access.consent !== input.consent || !hasScreenAccess(access, page)) {
                    throw new GeoError(403, "screen_unavailable");
                }
                if ((await activeVisitorGuide(tx, runtime)).length)
                    throw new GeoError(409, "guidance_already_active");
                const task = conversation.adaptiveTask;
                let target;
                let expiresAt = 0;
                let canFollowClick = false;
                let observeAfterClick = false;
                let locationTask;
                let transitionCandidates;
                let transition;
                const locationOnly = task?.plan.kind === "workflow" && task.plan.location === true;
                if (task && (taskStatus(task) === "guiding" || locationOnly && ["ready", "completed"].includes(task.status) && task.expiresAt > Date.now())) {
                    const next = await taskInstruction(tx, runtime, task, page, access);
                    if (next.target && taskHighlight(runtime, task, page, next.target).actionId === input.actionId) {
                        expiresAt = task.expiresAt;
                        canFollowClick = !!next.canFollowClick;
                        const step = task.plan.kind === "workflow" && task.plan.steps[task.step];
                        observeAfterClick = !!step && ["visible", "selected", "expanded", "observe", "reviewed_value", "visitor_value"].includes(step.completion.type);
                        if (step && (step.completion.type === "reviewed_value" || step.completion.type === "visitor_value")) {
                            const expected = await reviewedGuideValue(tx, runtime, task, page);
                            const control = page.active.elements.find(element => element.id === expected?.id);
                            if (expected && control) {
                                const { label, role, selectors, parentLabel, container } = control;
                                transition = { target: { label, role, selectors, parentLabel, container }, expectedValue: expected.value };
                            }
                            else
                                observeAfterClick = false;
                        }
                        if (step && (step.completion.type === "visible" || step.completion.type === "selected" || step.completion.type === "expanded")) {
                            const ref = step.completion.type === "visible" ? step.completion.target : step.control;
                            const expected = [...page.active.elements, ...currentDiscovered(access, page)].find(element => element.id === ref && canHighlight(element));
                            if (expected) {
                                const { label, role, selectors, parentLabel, container } = expected;
                                transition = { target: { label, role, selectors, parentLabel, container, ...(!page.active.elements.some(element => element.id === expected.id) && { discovered: true, ordinary: !selectors.length }) }, ...(step.completion.type === "selected" && { selected: true }), ...(step.completion.type === "expanded" && { expanded: true }) };
                            }
                        }
                        target = [...page.active.elements, ...currentDiscovered(access ?? null, page)].find(element => element.id === next.target && canHighlight(element));
                        if (step && step.completion.type === "observe" && target) {
                            const description = evidenceDescription(target).toLowerCase();
                            transitionCandidates = page.active.elements.filter(element => element.id !== target.id && canHighlight(element) &&
                                (element.parentLabel === target.label || description.includes(element.label.toLowerCase())))
                                .slice(0, 4).map(({ label, role, selectors, parentLabel, container }) => ({ label, role, selectors, parentLabel, container }));
                            const proof = access.discovery?.grounding?.[target.id];
                            if (proof && !target.selectors.length && target.role === "combobox") {
                                const labels = step.pendingReveal ? [step.pendingReveal] : proof.reveals ?? [];
                                transitionCandidates.push(...labels.slice(0, 4).map(({ label, role }) => ({ label, role, selectors: [], discovered: true, ordinary: true })));
                            }
                        }
                        if (locationOnly && target) {
                            if (task.status === "ready") {
                                task.status = "guiding";
                                task.revision++;
                                await tx.update(conversations).set({ adaptiveTask: task }).where(conversationScope(runtime, conversation.id));
                            }
                            if (task.status === "guiding")
                                locationTask = { id: task.id, revision: task.revision };
                        }
                    }
                }
                if (!target) {
                    if (!acceptsNewTask(task))
                        throw new GeoError(409, "guidance_already_active");
                    const [turn] = await tx.select({ id: turns.id, answer: turns.answer }).from(turns).where(and(eq(turns.conversationId, conversation.id), eq(turns.status, "completed"), sql `json_extract(${turns.answer}, '$.actions[0].actionId') = ${input.actionId}`)).limit(1);
                    const action = highlightAction.safeParse(turn?.answer?.actions?.[0]);
                    if (!turn || !action.success || action.data.expiresAt <= Date.now())
                        throw new GeoError(410, "highlight_expired");
                    expiresAt = action.data.expiresAt;
                    target = [...page.active.elements, ...currentDiscovered(access, page)].find(element => canHighlight(element) && input.actionId === highlightId({
                        turn: turn.id, owner: runtime.claims.sub, widgetVersion: runtime.agent.version.id, page: page.id,
                        revision: page.revision, element: element.id, expiresAt,
                    }));
                }
                if (!target)
                    throw new GeoError(410, "highlight_expired");
                let instruction;
                if (target.destination) {
                    const targetUrl = new URL(target.destination, runtime.agent.origin);
                    const rules = runtime.agent.definition.targeting.pageRules;
                    const destination = (!rules.length || matchesRules(targetUrl.pathname, rules)) && await approvedPage(tx, runtime, targetUrl.href);
                    if (!destination || destination.route !== target.destination)
                        throw new GeoError(410, "highlight_expired");
                    instruction = `Select “${target.label}” to open ${destination.name}.`;
                }
                const { label, role, container, selectors, parentLabel, destination } = target;
                if (locationOnly)
                    instruction = `Look for “${label}”.`;
                return { page: page.route, revision: page.revision, target: { label, role, container, selectors, parentLabel, destination,
                        ...(!page.active.elements.some(element => element.id === target.id) && { discovered: true, ordinary: !selectors.length }) }, instruction, canFollowClick, observeAfterClick, ...(transition && { transition }), ...(transitionCandidates?.length && { transitionCandidates }), ...(locationTask && { locationTask }),
                    expiresAt: Math.min(expiresAt, access.expiresAt, Date.now() + 20_000) };
            });
        });
        async function activeGuidance(request, instanceId, connection) {
            const runtime = await authorize(request, true, connection);
            const { conversationId, guidanceId } = request.params;
            const conversation = await loadConversation(connection, runtime, conversationId);
            if (conversation.guidanceRevokedAt)
                throw new GeoError(410, "guidance_expired");
            const [session] = await connection.select().from(guidanceSessions).where(and(sessionScope(runtime, conversationId), eq(guidanceSessions.id, guidanceId), eq(guidanceSessions.instanceId, instanceId))).limit(1);
            if (!session)
                throw new GeoError(404, "guidance_not_found");
            return { runtime, session };
        }
        async function event(runtime, eventType, eventId = randomUUID()) {
            const { agent, claims } = runtime;
            const id = createHash("sha256").update(JSON.stringify([agent.site.id, agent.experience.id, claims.sub, eventType, eventId])).digest("hex");
            await db.insert(experienceEvents).values({
                id: `geo_${id}`, siteId: agent.site.id, experienceId: agent.experience.id, versionId: agent.version.id,
                anonymousId: claims.sub, eventType, timestamp: new Date(),
            }).onConflictDoNothing();
        }
        routes.post("/session", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request) => {
            const { url, identityToken } = z.object({ url: pageSchema, identityToken: z.string().max(4000).optional() }).strict().parse(request.body);
            const agent = await published(request, url);
            const key = agent.definition.geoAgent.identityPublicKey;
            const identity = identityToken && key ? verifyCustomerIdentity(identityToken, key, agent.site.publicId) : null;
            if (identityToken && !identity)
                throw new GeoError(401, "invalid_visitor_identity");
            if (!await visitorIsEligible(db, agent, identity ?? undefined))
                throw new GeoError(403, "geo_agent_ineligible");
            const screen = await currentInterfacePage(db, { orgId: agent.site.orgId, siteId: agent.site.id }, new URL(url), !!identity);
            const availability = screen?.active.liveEnabled ? { page: screen.route, revision: screen.revision } : liveView(await liveScope(db, { orgId: agent.site.orgId, siteId: agent.site.id }, new URL(url), !!identity));
            return { token: issueVisitorToken(agent, identity ?? undefined), versionId: agent.version.id, verified: Boolean(identity),
                ...(availability && { screen: availability }) };
        });
        routes.post("/conversations", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
            const runtime = await authorize(request);
            const input = z.object({ transfer: z.object({ from: z.string().min(1).max(80), to: z.uuid(), consent: z.uuid() })
                    .refine(({ from, to }) => from !== to).optional() }).parse(request.body ?? {});
            const now = new Date();
            const values = {
                id: input.transfer?.to ?? randomUUID(), siteId: runtime.agent.site.id, experienceId: runtime.agent.experience.id,
                versionId: runtime.agent.version.id, owner: runtime.claims.sub, createdAt: now, updatedAt: now, expiresAt: expiresAt(now),
            };
            const [conversation] = input.transfer ? await runEntitlementTransaction(db, async (tx) => {
                const transfer = input.transfer;
                const [existing] = await tx.select().from(conversations).where(conversationScope(runtime, transfer.to, now)).limit(1);
                if (existing)
                    return [existing];
                const [previous] = await tx.select().from(conversations).where(conversationScope(runtime, transfer.from, now)).limit(1);
                const consent = previous && siteScreenConsent(previous.screenAccess, previous.guidanceRevokedAt);
                const access = previous?.screenAccess;
                if (!access || !consent || consent.consent !== transfer.consent)
                    return tx.insert(conversations).values(values).returning();
                // Move the grant without carrying page observations or extending its lifetime.
                await tx.update(conversations).set({ screenAccess: null }).where(conversationScope(runtime, transfer.from, now));
                return tx.insert(conversations).values({ ...values, screenAccess: {
                        pageId: access.pageId, revision: access.revision, scope: "site", consent: randomUUID(),
                        expiresAt: Math.min(consent.expiresAt, runtime.claims.exp * 1000, values.expiresAt.getTime()),
                    } }).returning();
            }) : await db.insert(conversations).values(values).returning();
            await event(runtime, "geo_agent_conversation_started", conversation.id).catch(() => { });
            return reply.code(201).send({ conversationId: conversation.id, screen: await availableScreen(runtime, request.query.url),
                ...(input.transfer && { screenConsent: siteScreenConsent(conversation.screenAccess, conversation.guidanceRevokedAt) }) });
        });
        routes.get("/conversations/:conversationId", async (request) => {
            const runtime = await authorize(request);
            const { conversationId } = request.params;
            const conversation = await loadConversation(db, runtime, conversationId);
            if (conversation.guidanceRevokedAt && runtime.claims.identity)
                throw new GeoError(404, "conversation_not_found");
            const { url, screenOnly } = request.query;
            const screen = !conversation.guidanceRevokedAt ? await availableScreen(runtime, url) : undefined;
            const screenConsent = siteScreenConsent(conversation.screenAccess, conversation.guidanceRevokedAt);
            if (screenOnly === "1")
                return { conversationId: conversation.id, screen, screenConsent };
            const messages = await db.select({ messageId: turns.id, question: turns.question, answer: turns.answer, feedback: turns.feedback })
                .from(turns).where(and(eq(turns.conversationId, conversation.id), eq(turns.status, "completed"))).orderBy(turns.createdAt).limit(MAX_TURNS);
            const guidance = runtime.agent.definition.geoAgent.guidance?.enabled ? await latestGuidance(db, runtime, conversation.id) : null;
            return { conversationId: conversation.id, messages, screen, screenConsent, ...(guidance ? { guidance: guidanceStatus(guidance) } : {}) };
        });
        routes.delete("/conversations/:conversationId", async (request, reply) => {
            const runtime = await authorize(request);
            const { conversationId } = request.params;
            const [deleted] = await db.delete(conversations).where(conversationScope(runtime, conversationId)).returning({ id: conversations.id });
            if (!deleted)
                throw new GeoError(404, "conversation_not_found");
            for (const [key, controller] of active)
                if (key.startsWith(`${deleted.id}/`))
                    controller.abort();
            await event(runtime, "geo_agent_conversation_deleted", deleted.id).catch(() => { });
            return reply.code(204).send();
        });
        routes.post("/conversations/:conversationId/guidance", { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } }, async (request) => {
            const { actionId, instanceId, identityToken } = acceptGuidance.parse(request.body);
            const { conversationId } = request.params;
            const { url } = z.object({ url: pageSchema }).parse(request.query);
            return runEntitlementTransaction(db, async (tx) => {
                const runtime = await authorize(request, false, tx);
                const conversation = await loadConversation(tx, runtime, conversationId);
                if (conversation.guidanceRevokedAt)
                    throw new GeoError(410, "guidance_expired");
                if (runtime.claims.identity) {
                    const key = runtime.agent.definition.geoAgent.identityPublicKey;
                    if (!key || !identityToken || verifyCustomerIdentity(identityToken, key, runtime.agent.site.publicId) !== runtime.claims.identity) {
                        throw new GeoError(401, "invalid_visitor_identity");
                    }
                }
                const [turn] = await tx.select().from(turns).where(and(eq(turns.conversationId, conversation.id), eq(turns.status, "completed"), sql `json_extract(${turns.answer}, '$.actions[0].actionId') = ${actionId}`)).limit(1);
                const action = guidanceAction.safeParse(turn?.answer?.actions?.[0]);
                if (!action.success || action.data.expiresAt <= Date.now())
                    throw new GeoError(410, "guidance_expired");
                const recommendation = turn?.skillDiagnostics?.recommendation;
                if (recommendation?.decision !== "recommend_skill")
                    throw new GeoError(409, "guidance_unavailable");
                const guide = await guideForRuntime(tx, runtime, { skillId: recommendation.skillId, skillRevision: recommendation.skillVersionId });
                if (!guide)
                    throw new GeoError(409, "guidance_unavailable");
                const entry = entryDecision(guide.definition, new URL(url), guide.skill.entryPath, guide.guide.buildUrl);
                if (!entry)
                    throw new GeoError(409, "guidance_entry_unavailable");
                const session = await createGuidance(tx, runtime, conversation.id, turn.id, instanceId, guide);
                if (!session)
                    throw new GeoError(409, "guidance_already_active");
                await tx.update(conversations).set({ adaptiveTask: null }).where(eq(conversations.id, conversation.id));
                return { guidanceId: session.id, expiresAt: session.expiresAt.getTime(), entry };
            });
        });
        routes.post("/conversations/:conversationId/guidance/revoke", { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } }, async (request, reply) => {
            const { conversationId } = request.params;
            await runEntitlementTransaction(db, async (tx) => {
                const runtime = await authorize(request, true, tx);
                const conversation = await loadConversation(tx, runtime, conversationId);
                const now = new Date();
                if (conversation.guidanceRevokedAt)
                    return;
                await tx.update(conversations).set({ guidanceRevokedAt: now, screenAccess: null, adaptiveTask: null }).where(eq(conversations.id, conversation.id));
                await tx.update(turns).set({ skillDiagnostics: null }).where(eq(turns.conversationId, conversation.id));
                await tx.update(turns).set({ status: "cancelled", updatedAt: now }).where(and(eq(turns.conversationId, conversation.id), eq(turns.status, "running")));
                await tx.update(guidanceSessions).set({ state: "cancelled", updatedAt: now }).where(and(sessionScope(runtime, conversation.id), inArray(guidanceSessions.state, liveGuidanceStates)));
            });
            for (const [key, controller] of active)
                if (key.startsWith(`${conversationId}/`))
                    controller.abort();
            return reply.code(204).send();
        });
        routes.post("/conversations/:conversationId/guidance/:guidanceId/claim", { config: { rateLimit: { max: 45, timeWindow: "1 minute" } } }, async (request) => {
            const command = guidanceClaim.parse(request.body);
            const { url } = z.object({ url: pageSchema }).parse(request.query);
            return runEntitlementTransaction(db, async (tx) => {
                const { runtime, session } = await activeGuidance(request, command.instanceId, tx);
                if (!sessionLive(session))
                    throw new GeoError(410, "guidance_expired");
                if (command.operation === "restore" && runtime.claims.identity) {
                    const key = runtime.agent.definition.geoAgent.identityPublicKey;
                    if (!key || !command.identityToken || verifyCustomerIdentity(command.identityToken, key, runtime.agent.site.publicId) !== runtime.claims.identity) {
                        throw new GeoError(401, "invalid_visitor_identity");
                    }
                }
                const guide = await guideForRuntime(tx, runtime, session);
                if (!guide || guide.version.id !== session.guideVersionId || guide.guide.id !== session.guideId) {
                    // Commit the terminal state and return a bounded error instead of rolling it back.
                    await tx.update(guidanceSessions).set({ state: "failed", failure: "unavailable", updatedAt: new Date() })
                        .where(eq(guidanceSessions.id, session.id));
                    return { state: "unavailable" };
                }
                if (command.operation === "check")
                    return { state: session.state };
                if (!session.claimedAt) {
                    const entry = entryDecision(guide.definition, new URL(url), guide.skill.entryPath, guide.guide.buildUrl);
                    if (entry?.mode !== "here")
                        throw new GeoError(409, "guidance_entry_unavailable");
                    await tx.update(guidanceSessions).set({ claimedAt: new Date() }).where(eq(guidanceSessions.id, session.id));
                }
                return { state: session.state, ...guidanceDelivery(session, guide) };
            });
        });
        routes.post("/conversations/:conversationId/guidance/:guidanceId/events", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (request) => {
            const input = guidanceEvent.parse(request.body);
            return runEntitlementTransaction(db, async (tx) => {
                const { runtime, session } = await activeGuidance(request, input.instanceId, tx);
                if (input.sequence <= session.sequence || !sessionLive(session))
                    return guidanceStatus(session);
                if (input.type === "cancelled") {
                    const [saved] = await tx.update(guidanceSessions).set({ state: "cancelled", sequence: input.sequence, updatedAt: new Date() })
                        .where(eq(guidanceSessions.id, session.id)).returning();
                    return guidanceStatus(saved);
                }
                if (!session.claimedAt)
                    throw new GeoError(409, "guidance_not_started");
                const guide = await guideForRuntime(tx, runtime, session);
                if (!guide || guide.version.id !== session.guideVersionId || guide.guide.id !== session.guideId) {
                    const [saved] = await tx.update(guidanceSessions).set({ state: "failed", failure: "unavailable", updatedAt: new Date() })
                        .where(eq(guidanceSessions.id, session.id)).returning();
                    return guidanceStatus(saved);
                }
                const index = guide.definition.steps.findIndex(step => step.id === input.stepId);
                if (index < 0 || (input.type === "completed" && (!session.startedAt || index !== guide.definition.steps.length - 1))) {
                    throw new GeoError(400, "invalid_guidance_step");
                }
                const now = new Date();
                const state = input.type === "visible" || input.type === "advanced" ? "started" : input.type;
                const [updated] = await tx.update(guidanceSessions).set({
                    state, sequence: input.sequence, stepId: input.stepId, updatedAt: now,
                    startedAt: session.startedAt ?? (input.type === "visible" ? now : null),
                    advances: session.advances + Number(input.type === "advanced" && input.stepId !== session.stepId),
                    recoveries: session.recoveries + Number(input.type === "visible" && session.state === "waiting" && !!session.startedAt),
                    failure: input.failure ?? null,
                }).where(eq(guidanceSessions.id, session.id)).returning();
                return guidanceStatus(updated);
            });
        });
        routes.post("/conversations/:conversationId/messages", { bodyLimit: 12_000, config: { rateLimit: { max: 24, timeWindow: "1 minute" } } }, async (request, reply) => {
            const runtime = await authorize(request);
            const { conversationId } = request.params;
            const { question, requestId, screen } = z.object({ question: questionSchema, requestId: requestIdSchema, screen: z.unknown().optional() }).strict().parse(request.body);
            const browserUrl = request.query.url;
            const { agent } = runtime;
            const now = new Date();
            const usageDay = day(now);
            const { turn, revoked, observed, adaptiveTask, screenAccess } = await runEntitlementTransaction(db, async (tx) => {
                const [conversation] = await tx.select({ id: conversations.id, guidanceRevokedAt: conversations.guidanceRevokedAt, screenAccess: conversations.screenAccess, adaptiveTask: conversations.adaptiveTask })
                    .from(conversations).where(conversationScope(runtime, conversationId, now));
                const revoked = !!conversation?.guidanceRevokedAt;
                if (!conversation || revoked && runtime.claims.identity)
                    throw new GeoError(404, "conversation_not_found");
                await tx.update(turns).set({ status: "failed", updatedAt: now }).where(and(eq(turns.conversationId, conversation.id), eq(turns.status, "running"), lt(turns.updatedAt, new Date(now.getTime() - TIMEOUT * 2))));
                const [previous] = await tx.select().from(turns).where(and(eq(turns.conversationId, conversation.id), eq(turns.requestId, requestId)));
                if (previous?.question !== undefined && previous.question !== question)
                    throw new GeoError(409, "request_id_conflict");
                if (previous?.status === "completed")
                    return { turn: previous, revoked, observed: undefined, adaptiveTask: conversation.adaptiveTask, screenAccess: conversation.screenAccess };
                const [running] = await tx.select({ id: turns.id }).from(turns).where(and(eq(turns.conversationId, conversation.id), eq(turns.status, "running")));
                if (running)
                    throw new GeoError(409, "response_in_progress");
                const [{ total }] = await tx.select({ total: count() }).from(turns).where(eq(turns.conversationId, conversation.id));
                if ((!previous && total >= MAX_TURNS) || (previous && previous.attempt >= 3))
                    throw new GeoError(429, "conversation_limit");
                const [available] = await tx.insert(usage).values({ siteId: agent.site.id, day: usageDay, tokens: RESERVATION })
                    .onConflictDoUpdate({
                    target: [usage.siteId, usage.day], set: { tokens: sql `${usage.tokens} + ${RESERVATION}` },
                    setWhere: lte(usage.tokens, env.GEO_AGENT_DAILY_TOKEN_LIMIT - RESERVATION),
                }).returning({ tokens: usage.tokens });
                if (!available)
                    throw new GeoError(429, "geo_agent_daily_limit");
                const page = !revoked && screen && conversation.screenAccess ? await approvedPage(tx, runtime, browserUrl) : null;
                const data = page ? await consumeScreen(tx, conversation, screen, page, requestId, now.getTime(), question) : undefined;
                const observed = page && data ? { revision: page.revision, data, capturedAt: now.getTime() } : undefined;
                await tx.update(conversations).set({ updatedAt: now, expiresAt: expiresAt(now) }).where(eq(conversations.id, conversation.id));
                if (previous) {
                    const [retry] = await tx.update(turns).set({ status: "running", attempt: previous.attempt + 1, reservedTokens: RESERVATION, updatedAt: now })
                        .where(eq(turns.id, previous.id)).returning();
                    return { turn: retry, revoked, observed, adaptiveTask: conversation.adaptiveTask, screenAccess: conversation.screenAccess };
                }
                const [added] = await tx.insert(turns).values({
                    conversationId: conversation.id, siteId: agent.site.id, requestId, question, status: "running",
                    reservedTokens: RESERVATION, createdAt: now, updatedAt: now,
                }).returning();
                return { turn: added, revoked, observed, adaptiveTask: conversation.adaptiveTask, screenAccess: conversation.screenAccess };
            });
            reply.header("X-Accel-Buffering", "no");
            if (turn.status === "completed") {
                const result = turn.answer;
                return reply.type(ndjson).send(JSON.stringify({ type: "complete", result }) + "\n");
            }
            const stream = new PassThrough();
            reply.type(ndjson).send(stream);
            const controller = new AbortController();
            const controllerKey = `${turn.conversationId}/${turn.requestId}`;
            active.set(controllerKey, controller);
            const onClose = () => { if (!reply.raw.writableFinished)
                controller.abort(); };
            reply.raw.once("close", onClose);
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT)]);
            const stillRunning = and(eq(turns.id, turn.id), eq(turns.attempt, turn.attempt), eq(turns.status, "running"));
            const timer = setInterval(() => {
                void db.select({ id: turns.id }).from(turns).where(stillRunning).limit(1)
                    .then(rows => { if (!rows.length)
                    controller.abort(); }).catch(() => controller.abort());
            }, 1800);
            timer.unref();
            const started = performance.now();
            streamItem(stream, { type: "started", schemaVersion: 1, conversationId: turn.conversationId, messageId: turn.id, requestId });
            void (async () => {
                try {
                    await event(runtime, "geo_agent_message_sent", turn.id).catch(() => { });
                    const recent = revoked ? [] : await db.select({ question: turns.question, answer: turns.answer, diagnostics: turns.skillDiagnostics }).from(turns).where(and(eq(turns.conversationId, turn.conversationId), eq(turns.status, "completed"))).orderBy(desc(turns.createdAt)).limit(4);
                    const history = recent.reverse().map(row => ({
                        question: row.question, message: row.answer.message,
                        ...(row.diagnostics?.action?.outcome === "clarification" && { clarification: true }),
                    }));
                    const workflow = !revoked && agent.definition.geoAgent.guidance?.enabled ? await latestGuidance(db, runtime, turn.conversationId, true) : null;
                    const currentGuide = workflow?.claimedAt && workflow.conversationId === turn.conversationId ? await guideForRuntime(db, runtime, workflow) : null;
                    const stepIndex = currentGuide?.definition.steps.findIndex(step => step.id === workflow?.stepId) ?? -1;
                    const body = currentGuide?.definition.steps[stepIndex]?.content.body.trim();
                    const instruction = body && body.length <= 400 && !/[<>\[\]\r\n]|https?:|mailto:|\{\{/i.test(body) ? body : undefined;
                    const productContext = currentGuide && workflow && stepIndex >= 0 && currentGuide.version.id === workflow.guideVersionId ? {
                        schemaVersion: 1, workflow: currentGuide.skill.metadata.name,
                        step: stepIndex + 1, instruction,
                        total: currentGuide.definition.steps.length, state: workflow.state === "waiting" ? "waiting" : "in_progress",
                    } : undefined;
                    const interfacePage = revoked ? null : await approvedPage(db, runtime, browserUrl);
                    const consent = hasScreenAccess(screenAccess, interfacePage);
                    const temporary = consent && observed?.revision === interfacePage?.revision ? observed?.data.discovered ?? [] : [];
                    const current = interfacePage ? { ...interfacePage,
                        definition: { ...interfacePage.active, elements: [...interfacePage.active.elements, ...temporary] },
                        discoveredIds: new Set(temporary.map(element => element.id)), grounding: observed?.data.grounding } : undefined;
                    const livePage = !revoked ? await currentLivePage(db, runtime, browserUrl) : undefined;
                    const taskActive = !!adaptiveTask && !acceptsNewTask(adaptiveTask);
                    const localTrace = request.headers["x-geo-local-trace"] === "1" && isInterfaceDevUrl(new URL(browserUrl))
                        ? createGeoLocalTrace() : undefined;
                    const result = await answerFromKnowledge({
                        localTrace,
                        db, scope: { orgId: agent.site.orgId, siteId: agent.site.id }, config: revoked ? { ...agent.definition.geoAgent, sourceIds: [] } : agent.definition.geoAgent, provider, embedder,
                        question, trustedContext: observed?.data.trustedContext, history, productContext, page: current, signal,
                        navigation: current ? async () => buildNavigationGraph(await taskPages(db, runtime, current.route)) : undefined,
                        task: !revoked && !workflow && taskActive && adaptiveTask ? async () => {
                            const next = await taskInstruction(db, runtime, adaptiveTask, interfacePage);
                            const total = !adaptiveTask.live && adaptiveTask.plan.kind !== "document" ? adaptiveTask.plan.steps.length : undefined;
                            return { status: taskStatus(adaptiveTask), objective: adaptiveTask.goal, step: adaptiveTask.step + 1,
                                total, completed: adaptiveTask.step, remaining: total === undefined ? undefined : Math.max(0, total - adaptiveTask.step),
                                instruction: adaptiveTask.live?.instruction ?? (next.valid ? next.instruction : undefined) };
                        } : undefined,
                        async currentProgress() {
                            if (workflow && productContext) {
                                const live = await latestGuidance(db, runtime, turn.conversationId, true);
                                return live?.id === workflow.id && live.stepId === workflow.stepId && live.state === workflow.state;
                            }
                            if (!adaptiveTask || !taskActive)
                                return false;
                            const fresh = await loadConversation(db, runtime, turn.conversationId);
                            return !fresh.guidanceRevokedAt && fresh.adaptiveTask?.id === adaptiveTask.id
                                && fresh.adaptiveTask.revision === adaptiveTask.revision && taskStatus(fresh.adaptiveTask) === taskStatus(adaptiveTask)
                                && taskStatus(fresh.adaptiveTask) !== "expired";
                        },
                        screen: { available: !!interfacePage?.active.liveEnabled, consent,
                            observation: consent && observed?.revision === interfacePage?.revision ? observed?.data : undefined,
                            observedAt: consent ? observed?.capturedAt : undefined,
                            async current() {
                                if (!consent)
                                    return false;
                                const [conversation, freshPage] = await Promise.all([
                                    loadConversation(db, runtime, turn.conversationId), approvedPage(db, runtime, browserUrl),
                                ]);
                                return !conversation.guidanceRevokedAt && conversation.screenAccess?.consent === screenAccess?.consent
                                    && freshPage?.id === interfacePage?.id && freshPage?.revision === interfacePage?.revision
                                    && hasScreenAccess(conversation.screenAccess, freshPage);
                            },
                        },
                        access: { origin: agent.origin, pageUrl: browserUrl, siteName: agent.site.domain ?? undefined, verifiedIdentity: runtime.claims.identity,
                            permitted: !revoked, canStart: !revoked && !workflow && !taskActive, adaptiveExecution: !!livePage, hasActiveGuidance: !!workflow || taskActive },
                        onDelta() { },
                    });
                    signal.throwIfAborted();
                    const answer = { schemaVersion: 1, conversationId: turn.conversationId, messageId: turn.id, message: result.message, citations: result.citations, actions: [] };
                    const persisted = await runEntitlementTransaction(db, async (tx) => {
                        answer.actions = [];
                        answer.message = result.message;
                        answer.citations = result.citations;
                        delete answer.requiresScreen;
                        const recommendation = result.diagnostics?.recommendation;
                        if (agent.definition.geoAgent.guidance?.enabled && !workflow && acceptsNewTask(adaptiveTask) && recommendation?.decision === "recommend_skill") {
                            const { url } = z.object({ url: pageSchema }).parse(request.query);
                            const fresh = await loadPublishedAgent(tx, agent.site.publicId, agent.experience.id, url, request.headers.origin);
                            const [conversation] = await tx.select({ revoked: conversations.guidanceRevokedAt }).from(conversations).where(eq(conversations.id, turn.conversationId)).limit(1);
                            if (conversation && !conversation.revoked && fresh?.version.id === agent.version.id && await visitorIsEligible(tx, fresh, runtime.claims.identity)) {
                                const guide = await guideForRuntime(tx, { ...runtime, agent: fresh }, { skillId: recommendation.skillId, skillRevision: recommendation.skillVersionId });
                                if (guide) {
                                    if (entryDecision(guide.definition, new URL(url), guide.skill.entryPath, guide.guide.buildUrl)) {
                                        answer.actions = [guidanceAction.parse({ type: "start_guide", actionId: randomUUID(), label: "Guide me", expiresAt: Date.now() + recommendationDurationMs })];
                                    }
                                    else {
                                        answer.message = "This walkthrough cannot start from this page.";
                                        answer.citations = [];
                                    }
                                }
                            }
                        }
                        if (!answer.actions.length && !workflow && !revoked && result.taskPlan) {
                            const conversation = await loadConversation(tx, runtime, turn.conversationId);
                            const freshAgent = await loadPublishedAgent(tx, agent.site.publicId, agent.experience.id, browserUrl, request.headers.origin);
                            const permitted = freshAgent?.version.id === agent.version.id && await visitorIsEligible(tx, freshAgent, runtime.claims.identity);
                            const plan = result.taskPlan;
                            const freshPage = plan.kind !== "document" ? await approvedPage(tx, runtime, browserUrl) : null;
                            const initial = plan.kind !== "document" ? plan.steps[0] : undefined;
                            const routeCurrent = initial && freshPage && initial.page === freshPage.id && initial.revision === freshPage.revision
                                && (await taskInstruction(tx, runtime, { plan, step: 0 }, freshPage, conversation.screenAccess)).valid;
                            const adaptivePage = plan.kind === "workflow" && plan.adaptive ? await currentLivePage(tx, runtime, browserUrl) : undefined;
                            const adaptiveCurrent = !!adaptivePage && plan.kind === "workflow" && !!plan.execution && policyCurrent(adaptivePage.policy, plan.execution);
                            const documentCurrent = plan.kind === "document" && (await activeDocumentSteps(tx, {
                                orgId: agent.site.orgId, siteId: agent.site.id, sourceIds: agent.definition.geoAgent.sourceIds,
                            }, plan.chunk)).length > 1;
                            if (!conversation.guidanceRevokedAt && permitted && (routeCurrent || documentCurrent || adaptiveCurrent) && acceptsNewTask(conversation.adaptiveTask)
                                && !(await activeVisitorGuide(tx, runtime)).length) {
                                const locationOnly = plan.kind === "workflow" && plan.location;
                                const expiresAt = Math.min(Date.now() + (locationOnly ? recommendationDurationMs : 20 * 60_000), conversation.expiresAt.getTime());
                                const task = { schemaVersion: 1, id: randomUUID(), goal: result.objective ?? question, ...(result.objective && result.objective !== question && { request: question }), plan: result.taskPlan,
                                    revision: 1, step: 0, status: "ready", expiresAt, ...(adaptiveCurrent && adaptivePage && { live: initialLiveState(adaptivePage.policy.revision) }) };
                                await tx.update(conversations).set({ adaptiveTask: task }).where(eq(conversations.id, conversation.id));
                                answer.actions = locationOnly && initial && freshPage ? [taskHighlight(runtime, task, freshPage, initial.control)]
                                    : [taskOffer.parse({ type: "start_task", actionId: task.id, label: plan.kind === "workflow" && plan.execution ? "Allow Geo to act" : "Guide me through this", expiresAt })];
                                if (freshPage?.active.liveEnabled || adaptiveCurrent)
                                    answer.requiresScreen = true;
                            }
                        }
                        const issued = answer.actions.length > 0;
                        const rejectedAtIssuance = result.actionDecision.outcome === "interactive" && !issued;
                        localTrace?.record("action_issuance", { issued, rejectedAtIssuance, plan: result.taskPlan?.kind,
                            actionTypes: answer.actions.map(action => action.type), requiresScreen: !!answer.requiresScreen });
                        if (rejectedAtIssuance && answer.message === result.message) {
                            answer.message = "That guidance is no longer available here. Ask again for an updated option.";
                            answer.citations = [];
                        }
                        const firstDeltaMs = Math.round(performance.now() - started);
                        const [updated] = await tx.update(turns).set({
                            status: "completed", answer, usedTokens: result.tokens, retrievedCount: result.retrievedCount,
                            skillDiagnostics: revoked ? null : { ...result.diagnostics, agent: { ...result.reasoning,
                                    firstDeltaMs, firstActionMs: issued ? firstDeltaMs : null },
                                action: { ...result.actionDecision, issued, rejectedAtIssuance } },
                            provider: result.provider, model: result.model, latencyMs: Math.round(performance.now() - started),
                            firstDeltaMs, updatedAt: new Date(),
                        }).where(stillRunning).returning({ id: turns.id });
                        if (!updated)
                            return false;
                        await tx.update(usage).set({ tokens: sql `max(0, ${usage.tokens} - ${RESERVATION} + ${result.tokens})` })
                            .where(and(eq(usage.siteId, agent.site.id), eq(usage.day, usageDay)));
                        return true;
                    });
                    if (!persisted)
                        throw new GeoError(409, "response_cancelled");
                    streamItem(stream, { type: "delta", text: answer.message });
                    streamItem(stream, { type: "citations", citations: answer.citations });
                    streamItem(stream, { type: "complete", result: answer });
                    await event(runtime, "geo_agent_response_completed", turn.id).catch(() => { });
                }
                catch {
                    const aborted = controller.signal.aborted;
                    await db.update(turns).set({ status: aborted ? "cancelled" : "failed", updatedAt: new Date(), latencyMs: Math.round(performance.now() - started) })
                        .where(stillRunning).catch(() => { });
                    if (!aborted)
                        await event(runtime, "geo_agent_response_failed", `${turn.id}/${turn.attempt}`).catch(() => { });
                    streamItem(stream, { type: "error", code: aborted ? "response_cancelled" : signal.aborted ? "response_timeout" : "response_failed" });
                }
                finally {
                    clearInterval(timer);
                    if (active.get(controllerKey) === controller)
                        active.delete(controllerKey);
                    reply.raw.removeListener("close", onClose);
                    stream.end();
                }
            })();
            return reply;
        });
        routes.post("/conversations/:conversationId/messages/:requestId/cancel", async (request, reply) => {
            const runtime = await authorize(request);
            const { conversationId, requestId } = request.params;
            await loadConversation(db, runtime, conversationId);
            const [cancelled] = await db.update(turns).set({ status: "cancelled", updatedAt: new Date() }).where(and(eq(turns.conversationId, conversationId), eq(turns.requestId, requestId), eq(turns.status, "running"))).returning({ id: turns.id });
            if (cancelled)
                active.get(`${conversationId}/${requestId}`)?.abort();
            return reply.code(204).send();
        });
        routes.put("/conversations/:conversationId/messages/:requestId/feedback", async (request, reply) => {
            const runtime = await authorize(request);
            const { conversationId, requestId: messageId } = request.params;
            const { value } = z.object({ value: z.enum(["helpful", "unhelpful"]) }).strict().parse(request.body);
            await loadConversation(db, runtime, conversationId);
            const [updated] = await db.update(turns).set({ feedback: value }).where(and(eq(turns.id, messageId), eq(turns.conversationId, conversationId), eq(turns.status, "completed"))).returning({ id: turns.id });
            if (!updated)
                throw new GeoError(404, "message_not_found");
            await event(runtime, "geo_agent_feedback_submitted", `${messageId}/${value}`).catch(() => { });
            return reply.code(204).send();
        });
        routes.post("/events", async (request, reply) => {
            const runtime = await authorize(request);
            const { type, eventId } = z.object({
                type: z.enum(["launcher_impression", "opened", "closed", "citation_clicked", "conversation_reset"]),
                eventId: requestIdSchema.optional(),
            }).strict().parse(request.body);
            await event(runtime, `geo_agent_${type}`, eventId);
            return reply.code(204).send();
        });
    }, { prefix: publicPath });
    const admin = [authenticate, requireOrgRole(db, "ADMIN")];
    async function adminAgent(params) {
        const [row] = await db.select({ id: experiences.id, domain: sites.domain, publicId: sites.publicId }).from(experiences).innerJoin(sites, eq(experiences.siteId, sites.id))
            .where(and(eq(sites.id, params.siteId), eq(sites.orgId, params.orgId), eq(experiences.id, params.experienceId), eq(experiences.widgetType, "geo_agent"))).limit(1);
        if (!row)
            throw new GeoError(404, "geo_agent_unavailable");
        return row;
    }
    app.post(`${adminPath}/preview`, { preHandler: admin, errorHandler: respondError, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request) => {
        const params = request.params;
        const site = await adminAgent(params);
        const { config, question, evaluation } = z.object({
            config: geoAgentConfig, question: questionSchema,
            evaluation: z.object({
                mode: z.enum(["admin", "visitor"]),
                url: pageSchema.optional(),
                identityToken: z.string().max(4000).optional(),
                priorQuestion: questionSchema.optional(),
                targeting: geoAgentDefinitionSchema.shape.targeting.optional(),
            }).strict().optional(),
        }).strict().parse(request.body);
        let origin;
        let verifiedIdentity;
        let permitted = true;
        if (site.domain) {
            try {
                origin = new URL(/^https?:\/\//i.test(site.domain) ? site.domain : `https://${site.domain}`).origin;
            }
            catch { /* A guide's origin restrictions remain in force. */ }
        }
        if (evaluation?.mode === "visitor") {
            if (!evaluation.url || !evaluation.targeting)
                throw new GeoError(400, "preview_visitor_context_required");
            const page = new URL(evaluation.url);
            const { targeting } = evaluation;
            const now = Date.now();
            const identityToken = evaluation.identityToken;
            if (identityToken) {
                verifiedIdentity = config.identityPublicKey ? verifyCustomerIdentity(identityToken, config.identityPublicKey, site.publicId) ?? undefined : undefined;
                if (!verifiedIdentity)
                    throw new GeoError(401, "invalid_visitor_identity");
            }
            permitted = config.enabled && config.showLauncher && !!origin && page.origin === origin
                && (!targeting.allowedOrigins?.length || targeting.allowedOrigins.includes(page.origin))
                && (!targeting.pageRules.length || matchesRules(page.pathname + page.search + page.hash, targeting.pageRules))
                && (!targeting.schedule?.startsAt || Date.parse(targeting.schedule.startsAt) <= now)
                && (!targeting.schedule?.endsAt || now < Date.parse(targeting.schedule.endsAt));
            if (targeting.audience.type !== "all") {
                const internalId = verifiedIdentity ? await resolveDeliveryUserId(db, params.siteId, verifiedIdentity) : null;
                permitted &&= !!internalId && await matchesExperienceAudience(db, params.siteId, internalId, targeting.audience);
            }
        }
        const previewPage = permitted && evaluation?.url && origin && new URL(evaluation.url).origin === origin
            ? await currentInterfacePage(db, params, new URL(evaluation.url), !!verifiedIdentity) : null;
        const previewPageUrl = evaluation?.url ?? origin;
        const result = await answerFromKnowledge({
            db, scope: params, config: permitted ? config : { ...config, sourceIds: [] }, question, provider, embedder,
            page: previewPage ? { ...previewPage, definition: previewPage.active } : undefined,
            navigation: previewPage && previewPageUrl ? async () => buildNavigationGraph(await eligibleNavigationPages(db, params, new URL(previewPageUrl), !!verifiedIdentity, path => path === previewPage.route || !path.includes(":")
                && (!evaluation?.targeting?.pageRules.length || matchesRules(path, evaluation.targeting.pageRules)))) : undefined,
            history: evaluation?.priorQuestion ? [{ question: evaluation.priorQuestion, message: "" }] : [],
            screen: { available: !!previewPage?.active.liveEnabled, consent: false, async current() { return false; } },
            access: { origin, pageUrl: previewPageUrl, siteName: site.domain ?? undefined, verifiedIdentity, preview: true, permitted, canStart: permitted },
            signal: AbortSignal.timeout(TIMEOUT), onDelta() { },
        });
        const recommendation = result.diagnostics?.recommendation;
        let guidance;
        if (!config.guidance?.enabled)
            guidance = { available: false, reason: "guidance_disabled" };
        else if (!permitted || recommendation?.decision !== "recommend_skill" || !origin)
            guidance = { available: false, reason: "no_eligible_recommendation" };
        else {
            const guide = await resolveGuidanceGuide(db, params, { skillId: recommendation.skillId, skillRevision: recommendation.skillVersionId }, config.skillIds, origin, verifiedIdentity);
            const page = new URL(evaluation?.url ?? origin);
            const entry = guide && page.origin === origin && entryDecision(guide.definition, page, guide.skill.entryPath, guide.guide.buildUrl);
            guidance = entry ? { available: true, label: "Guide me", entry } : { available: false, reason: "guidance_entry_unavailable" };
        }
        const highlight = previewPage?.active.liveEnabled && result.highlight
            ? previewPage.active.elements.find(element => element.id === result.highlight && canHighlight(element)) : undefined;
        return { message: result.message, citations: result.citations, decision: recommendation, guidance,
            highlight: highlight ? { available: true, label: highlight.label } : {
                available: false, reason: !previewPage ? "No eligible approved page" : !previewPage.active.liveEnabled
                    ? "Screen access is unavailable on this page" : "No unique approved control matched the question",
            },
            navigation: result.navigation && navigationSummary(result.navigation),
            adaptiveTask: result.taskPlan && { source: result.taskPlan.kind, available: true, instruction: result.taskInstruction },
            actionDecision: result.actionDecision, candidates: result.candidates, documentation: result.documentation, retrievalMs: result.retrievalMs, reasoning: result.reasoning, permitted };
    });
    app.get(`${adminPath}/metrics`, { preHandler: admin, errorHandler: respondError }, async (request) => {
        const params = request.params;
        await adminAgent(params);
        const query = z.object({ since: z.iso.datetime().optional(), until: z.iso.datetime().optional(),
            granularity: z.enum(["hour", "day", "week"]).default("day"), compare: z.enum(["true", "false"]).default("false"),
        }).parse(request.query);
        const requestedSince = query.since ? new Date(query.since) : undefined;
        const until = query.until ? new Date(query.until) : undefined;
        const day = 86_400_000;
        const bucketSize = { hour: day / 24, day, week: day * 7 }[query.granularity];
        const duration = requestedSince && until ? until.getTime() - requestedSince.getTime() : 0;
        if (Boolean(requestedSince) !== Boolean(until) || requestedSince && (duration <= 0 || duration > 91 * day || duration > 220 * bucketSize)) {
            throw new GeoError(400, "invalid_metrics_range");
        }
        const retentionStart = Date.now() - env.GEO_AGENT_RETENTION_DAYS * day;
        const partialHistory = requestedSince !== undefined && requestedSince.getTime() < retentionStart;
        const since = partialHistory ? new Date(retentionStart) : requestedSince;
        if (until && until.getTime() <= retentionStart) {
            return { outsideRetention: true, retentionDays: env.GEO_AGENT_RETENTION_DAYS };
        }
        const scope = and(eq(conversations.siteId, params.siteId), eq(conversations.experienceId, params.experienceId));
        const guidanceScope = and(eq(guidanceSessions.siteId, params.siteId), eq(guidanceSessions.widgetId, params.experienceId));
        const peopleFields = { conversations: count(), visitors: sql `count(distinct ${conversations.owner})` };
        const responseFields = {
            helpful: sql `count(case when ${turns.feedback} = 'helpful' then 1 end)`,
            unhelpful: sql `count(case when ${turns.feedback} = 'unhelpful' then 1 end)`,
            averageLatencyMs: sql `round(avg(${turns.latencyMs}))`,
        };
        const offered = sql `json_extract(${turns.answer}, '$.actions[0].type') = 'start_guide'`;
        const messageFields = {
            ...responseFields,
            messages: count(), responses: sql `count(case when ${turns.status} = 'completed' then 1 end)`,
            failed: sql `count(case when ${turns.status} = 'failed' then 1 end)`,
            answeredWithKnowledge: sql `count(case when ${turns.status} = 'completed' and ${turns.retrievedCount} > 0 then 1 end)`,
            tokens: sql `coalesce(sum(${turns.usedTokens}), 0)`,
            guidanceRecommendations: sql `count(case when ${offered} then 1 end)`,
            skillRecommendations: sql `count(case when json_extract(${turns.skillDiagnostics}, '$.recommendation.decision') = 'recommend_skill' then 1 end)`,
            skillClarifications: sql `count(case when json_extract(${turns.skillDiagnostics}, '$.recommendation.decision') = 'clarify' then 1 end)`,
            skillNoMatches: sql `count(case when json_extract(${turns.skillDiagnostics}, '$.recommendation.decision') = 'insufficient_evidence' then 1 end)`,
            averageSkillRetrievalMs: sql `avg(json_extract(${turns.skillDiagnostics}, '$.retrievalMs'))`,
            averageFirstDeltaMs: sql `round(avg(${turns.firstDeltaMs}))`,
        };
        const guidanceFields = {
            accepted: sql `count(${guidanceSessions.id})`,
            started: sql `count(${guidanceSessions.startedAt})`,
            completed: sql `count(case when ${guidanceSessions.state} = 'completed' then 1 end)`,
            cancelled: sql `count(case when ${guidanceSessions.state} = 'cancelled' then 1 end)`,
            failed: sql `count(case when ${guidanceSessions.state} = 'failed' then 1 end)`,
            missingTargets: sql `count(case when ${guidanceSessions.failure} = 'missing_target' then 1 end)`,
            recoveries: sql `coalesce(sum(${guidanceSessions.recoveries}), 0)`,
            stepAdvances: sql `coalesce(sum(${guidanceSessions.advances}), 0)`,
        };
        const period = (column, start, end) => and(gte(column, start), lt(column, end));
        const conversationFilter = since && until ? and(scope, period(conversations.createdAt, since, until)) : scope;
        const turnFilter = (start, end) => and(scope, eq(turns.siteId, params.siteId), period(turns.createdAt, start, end));
        const currentTurns = since && until ? turnFilter(since, until) : scope;
        const summary = Promise.all([
            db.select(peopleFields).from(conversations).where(conversationFilter),
            db.select(messageFields).from(turns).innerJoin(conversations, eq(turns.conversationId, conversations.id)).where(currentTurns),
            since && until
                ? db.select(guidanceFields).from(turns).innerJoin(conversations, eq(turns.conversationId, conversations.id))
                    .innerJoin(guidanceSessions, eq(guidanceSessions.turnId, turns.id)).where(and(currentTurns, guidanceScope))
                : db.select(guidanceFields).from(guidanceSessions).where(guidanceScope),
        ]).then(([[people], [messages], [guidance]]) => ({ ...people, ...messages, guidance }));
        if (!requestedSince || !since || !until)
            return summary;
        const previousStart = new Date(requestedSince.getTime() - duration);
        const previous = query.compare === "true" && previousStart.getTime() >= retentionStart
            ? Promise.all([
                db.select(peopleFields).from(conversations).where(and(scope, period(conversations.createdAt, previousStart, requestedSince))),
                db.select(responseFields).from(turns).innerJoin(conversations, eq(turns.conversationId, conversations.id))
                    .where(turnFilter(previousStart, requestedSince)),
            ]).then(([[people], [responses]]) => ({ ...people, ...responses }))
            : null;
        // Shift the weekly boundary to Monday in UTC. The Unix epoch began on Thursday.
        const offset = query.granularity === "week" ? 3 * day : 0;
        const bucket = (column) => sql `cast((${column} + ${offset}) / ${bucketSize} as integer) * ${bucketSize} - ${offset}`;
        const conversationBucket = bucket(conversations.createdAt);
        const turnBucket = bucket(turns.createdAt);
        const skillId = sql `coalesce(${guidanceSessions.skillId}, json_extract(${turns.skillDiagnostics}, '$.recommendation.skillId'))`;
        const question = sql `lower(trim(${turns.question}))`;
        const questionCount = count();
        const ranked = (filter) => db.select({ label: question, count: questionCount }).from(turns)
            .innerJoin(conversations, eq(turns.conversationId, conversations.id)).where(and(currentTurns, filter))
            .groupBy(question).having(sql `${questionCount} >= 2`).orderBy(desc(questionCount), question).limit(5);
        const [totals, prior, usageBuckets, responseBuckets, skills, questions, knowledgeGaps] = await Promise.all([
            summary, previous,
            db.select({ bucket: conversationBucket, ...peopleFields }).from(conversations).where(conversationFilter).groupBy(conversationBucket),
            db.select({ bucket: turnBucket, ...responseFields }).from(turns)
                .innerJoin(conversations, eq(turns.conversationId, conversations.id)).where(currentTurns).groupBy(turnBucket),
            db.select({ id: skillId, name: sql `json_extract(${agentSkills.metadata}, '$.name')`,
                recommendations: sql `count(case when ${offered} then 1 end)`,
                accepted: guidanceFields.accepted, started: guidanceFields.started, completed: guidanceFields.completed, }).from(turns).innerJoin(conversations, eq(turns.conversationId, conversations.id))
                .leftJoin(guidanceSessions, and(eq(guidanceSessions.turnId, turns.id), guidanceScope))
                .leftJoin(agentSkills, and(eq(agentSkills.id, skillId), eq(agentSkills.siteId, params.siteId), eq(agentSkills.orgId, params.orgId)))
                .where(and(currentTurns, offered, sql `${skillId} is not null`)).groupBy(skillId, agentSkills.metadata)
                .orderBy(desc(sql `count(*)`), skillId),
            ranked(), ranked(and(eq(turns.status, "completed"), eq(turns.retrievedCount, 0))),
        ]);
        const usageByBucket = new Map(usageBuckets.map(row => [row.bucket, row]));
        const responsesByBucket = new Map(responseBuckets.map(row => [row.bucket, row]));
        const trend = [];
        for (let time = Math.floor((since.getTime() + offset) / bucketSize) * bucketSize - offset; time < until.getTime(); time += bucketSize) {
            const people = usageByBucket.get(time);
            const responses = responsesByBucket.get(time);
            trend.push({ date: new Date(time).toISOString(), conversations: people?.conversations ?? 0, visitors: people?.visitors ?? 0,
                helpful: responses?.helpful ?? 0, unhelpful: responses?.unhelpful ?? 0, averageLatencyMs: responses?.averageLatencyMs ?? null });
        }
        return { ...totals, previous: prior, trend, skills, questions, knowledgeGaps, retentionDays: env.GEO_AGENT_RETENTION_DAYS,
            partialHistory };
    });
    let cleanup;
    app.addHook("onReady", async () => {
        const prune = () => db.delete(conversations).where(lt(conversations.expiresAt, new Date())).catch(() => { });
        await prune();
        cleanup = setInterval(prune, 3_600_000);
        cleanup.unref();
    });
    app.addHook("onClose", async () => clearInterval(cleanup));
}
//# sourceMappingURL=geo-agent.js.map