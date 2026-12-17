import { executionEnabled } from "./execution.js";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { agentSkills, experiences, experienceVersions, sites } from "../../db/schema.js";
import { matchesExperienceAudience } from "../experiences/audience.js";
import { guideDefinitionSchema } from "../experiences/validation.js";
import { resolveDeliveryUserId } from "../identity/deliveryIdentity.js";
import { validateVectors } from "../knowledge/embeddings.js";
import { rankSkills } from "./ranking.js";
import { skillScope } from "./registry.js";
function availableBase(db, scope, ids, access) {
    return and(skillScope(scope), inArray(agentSkills.id, ids), eq(agentSkills.enabled, true), eq(agentSkills.indexState, "ready"), or(access.workflowPage ? isNotNull(agentSkills.workflow) : undefined, inArray(agentSkills.guideId, db.select({ id: experiences.id }).from(experiences)
        .innerJoin(sites, and(eq(sites.id, experiences.siteId), eq(sites.orgId, scope.orgId)))
        .innerJoin(experienceVersions, and(eq(experienceVersions.id, experiences.publishedVersionId), eq(experienceVersions.experienceId, experiences.id), eq(experienceVersions.state, "published")))
        .where(and(eq(experiences.siteId, scope.siteId), eq(experiences.kind, "guide"), eq(experiences.status, "published"), eq(experiences.publishedVersionId, agentSkills.guideVersionId))))));
}
export async function excludeGuide(metadata, definition, access, audience) {
    if (access.permitted === false)
        return "widget_targeting";
    if (metadata.preconditions.length)
        return "unverified_preconditions";
    const parsed = guideDefinitionSchema.safeParse(definition);
    if (!parsed.success)
        return "invalid_guide";
    const target = parsed.data.targeting;
    const now = Date.now();
    if (target.schedule?.startsAt && now < Date.parse(target.schedule.startsAt) ||
        target.schedule?.endsAt && now >= Date.parse(target.schedule.endsAt))
        return "outside_schedule";
    if (target.allowedOrigins?.length && (!access.origin || !target.allowedOrigins.includes(access.origin)))
        return "origin_restricted";
    if (target.audience.type !== "all" && !access.verifiedIdentity)
        return "verified_identity_required";
    if (!await audience(target.audience))
        return "audience_restricted";
    return undefined;
}
async function checkEligibility(db, scope, skills, access) {
    if (!skills.length)
        return new Map();
    const definitions = await db.select({ id: agentSkills.id, revision: agentSkills.revision, definition: experienceVersions.definition, workflow: agentSkills.workflow })
        .from(agentSkills).leftJoin(experienceVersions, eq(experienceVersions.id, agentSkills.guideVersionId))
        .where(availableBase(db, scope, skills.map(skill => skill.id), access));
    const byId = new Map(definitions.map(row => [row.id, row]));
    const outcomes = new Map();
    const memberships = new Map();
    let resolved;
    const audience = async (target) => {
        if (target.type === "all")
            return true;
        const key = JSON.stringify(target);
        if (!memberships.has(key)) {
            resolved ??= resolveDeliveryUserId(db, scope.siteId, access.verifiedIdentity);
            memberships.set(key, resolved.then(user => user ? matchesExperienceAudience(db, scope.siteId, user, target) : false));
        }
        return memberships.get(key);
    };
    for (const skill of skills) {
        const current = byId.get(skill.id);
        if (current?.revision === skill.versionId && current.workflow) {
            const { pages, mode } = current.workflow;
            const permitted = access.permitted !== false && !!access.workflowPage && (mode === "guide" || executionEnabled(scope.siteId))
                && (!pages.length || pages.includes(access.workflowPage));
            outcomes.set(skill.id, permitted ? undefined : "workflow_unavailable");
            continue;
        }
        outcomes.set(skill.id, current?.revision !== skill.versionId
            ? "guide_unavailable"
            : await excludeGuide(skill.metadata, current.definition, access, audience).catch(() => "eligibility_unverified"));
    }
    return outcomes;
}
export async function skillStillEligible(db, scope, skill, access) {
    const result = await checkEligibility(db, scope, [skill], access);
    return result.has(skill.id) && !result.get(skill.id);
}
export async function retrieveSkills(db, scope, ids, question, access, embedder, signal, list = false) {
    const started = performance.now();
    const where = ids.length ? availableBase(db, scope, ids, access) : undefined;
    let embeddingTokens = 0;
    let degraded = false;
    let vector;
    if (where && !list && embedder && access.permitted !== false) {
        try {
            const [modelMatch] = await db.select({ id: agentSkills.id }).from(agentSkills)
                .where(and(where, eq(agentSkills.embeddingKey, embedder.key))).limit(1);
            if (modelMatch) {
                const result = await embedder.embed([question], AbortSignal.any([signal, AbortSignal.timeout(2200)]));
                embeddingTokens = result.tokens;
                validateVectors(result.vectors, 1, embedder.dimensions);
                vector = result.vectors[0];
            }
        }
        catch {
            signal.throwIfAborted();
            degraded = true;
        }
    }
    const rows = async (includeVectors) => {
        const similarity = vector && includeVectors ? sql `CASE
      WHEN ${agentSkills.embeddingKey} = ${embedder.key} AND ${agentSkills.embedding} IS NOT NULL
      THEN 1.0 - vector_distance_cos(vector32(${agentSkills.embedding}), vector32(${JSON.stringify(vector)}))
      ELSE NULL END` : sql `NULL`;
        return where ? db.select({ id: agentSkills.id, versionId: agentSkills.revision, metadata: agentSkills.metadata, workflow: agentSkills.workflow, similarity })
            .from(agentSkills).where(where).limit(500) : [];
    };
    const matches = await rows(true).catch(error => {
        if (!vector)
            throw error;
        degraded = true;
        return rows(false);
    });
    signal.throwIfAborted();
    const ranked = rankSkills(list ? "" : question, matches.map(row => ({ ...row, name: row.metadata.name })));
    const outcomes = await checkEligibility(db, scope, ranked, access);
    signal.throwIfAborted();
    const eligibleActions = ranked.filter(skill => outcomes.has(skill.id) && !outcomes.get(skill.id));
    const candidates = access.inspect ? ranked.slice(0, 16).map(skill => ({
        id: skill.id, name: skill.name, score: skill.score, eligible: !outcomes.get(skill.id), reason: outcomes.get(skill.id),
    })) : [];
    return { eligibleActions, candidates, eligibleCount: eligibleActions.length,
        retrievalMs: Math.round(performance.now() - started), embeddingTokens, degraded };
}
//# sourceMappingURL=retrieval.js.map