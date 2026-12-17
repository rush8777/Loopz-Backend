import { executionEnabled } from "./execution.js";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { agentSkills, experiences, experienceVersions, sites } from "../../db/schema.js";
import { matchesExperienceAudience } from "../experiences/audience.js";
import { guideDefinitionSchema } from "../experiences/validation.js";
import { resolveDeliveryUserId } from "../identity/deliveryIdentity.js";
import { validateVectors, type KnowledgeEmbedder } from "../knowledge/embeddings.js";
import type { KnowledgeScope } from "../knowledge/retrieval.js";
import { rankSkills, type RankedSkill } from "./ranking.js";
import { skillScope } from "./registry.js";

type SkillAccess = { origin?: string; verifiedIdentity?: string; inspect?: boolean; permitted?: boolean; workflowPage?: string };
type Candidate = { id: string; name: string; score: number; eligible: boolean; reason?: string };

function availableBase(db: Db, scope: KnowledgeScope, ids: string[], access: SkillAccess) {
  return and(skillScope(scope), inArray(agentSkills.id, ids), eq(agentSkills.enabled, true), eq(agentSkills.indexState, "ready"),
    or(access.workflowPage ? isNotNull(agentSkills.workflow) : undefined,
      inArray(agentSkills.guideId, db.select({ id: experiences.id }).from(experiences)
      .innerJoin(sites, and(eq(sites.id, experiences.siteId), eq(sites.orgId, scope.orgId)))
      .innerJoin(experienceVersions, and(eq(experienceVersions.id, experiences.publishedVersionId),
        eq(experienceVersions.experienceId, experiences.id), eq(experienceVersions.state, "published")))
      .where(and(eq(experiences.siteId, scope.siteId), eq(experiences.kind, "guide"), eq(experiences.status, "published"),
        eq(experiences.publishedVersionId, agentSkills.guideVersionId))))));
}

export async function excludeGuide(
  metadata: RankedSkill["metadata"], definition: unknown, access: SkillAccess,
  audience: (target: typeof guideDefinitionSchema._output.targeting.audience) => Promise<boolean>,
) {
  if (access.permitted === false) return "widget_targeting";
  if (metadata.preconditions.length) return "unverified_preconditions";
  const parsed = guideDefinitionSchema.safeParse(definition);
  if (!parsed.success) return "invalid_guide";
  const target = parsed.data.targeting;
  const now = Date.now();
  if (target.schedule?.startsAt && now < Date.parse(target.schedule.startsAt) ||
      target.schedule?.endsAt && now >= Date.parse(target.schedule.endsAt)) return "outside_schedule";
  if (target.allowedOrigins?.length && (!access.origin || !target.allowedOrigins.includes(access.origin))) return "origin_restricted";
  if (target.audience.type !== "all" && !access.verifiedIdentity) return "verified_identity_required";
  if (!await audience(target.audience)) return "audience_restricted";
  return undefined;
}

async function checkEligibility(db: Db, scope: KnowledgeScope, skills: RankedSkill[], access: SkillAccess) {
  if (!skills.length) return new Map<string, string | undefined>();
  const definitions = await db.select({ id: agentSkills.id, revision: agentSkills.revision, definition: experienceVersions.definition, workflow: agentSkills.workflow })
    .from(agentSkills).leftJoin(experienceVersions, eq(experienceVersions.id, agentSkills.guideVersionId))
    .where(availableBase(db, scope, skills.map(skill => skill.id), access));
  const byId = new Map(definitions.map(row => [row.id, row]));
  const outcomes = new Map<string, string | undefined>();
  const memberships = new Map<string, Promise<boolean>>();
  let resolved: Promise<string | null> | undefined;
  const audience = async (target: typeof guideDefinitionSchema._output.targeting.audience) => {
    if (target.type === "all") return true;
    const key = JSON.stringify(target);
    if (!memberships.has(key)) {
      resolved ??= resolveDeliveryUserId(db, scope.siteId, access.verifiedIdentity);
      memberships.set(key, resolved.then(user => user ? matchesExperienceAudience(db, scope.siteId, user, target) : false));
    }
    return memberships.get(key)!;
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

export async function skillStillEligible(db: Db, scope: KnowledgeScope, skill: RankedSkill, access: SkillAccess) {
  const result = await checkEligibility(db, scope, [skill], access);
  return result.has(skill.id) && !result.get(skill.id);
}

export type SkillSearchResult = {
  eligibleActions: (RankedSkill & { score: number })[];
  candidates: Candidate[];
  eligibleCount: number;
  retrievalMs: number;
  embeddingTokens: number;
  degraded: boolean;
};

export async function retrieveSkills(db: Db, scope: KnowledgeScope, ids: string[], question: string, access: SkillAccess,
  embedder: KnowledgeEmbedder | null, signal: AbortSignal, list = false): Promise<SkillSearchResult> {
  const started = performance.now();
  const where = ids.length ? availableBase(db, scope, ids, access) : undefined;
  let embeddingTokens = 0;
  let degraded = false;
  let vector: number[] | undefined;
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
    } catch { signal.throwIfAborted(); degraded = true; }
  }
  const rows = async (includeVectors: boolean) => {
    const similarity = vector && includeVectors ? sql<number | null>`CASE
      WHEN ${agentSkills.embeddingKey} = ${embedder!.key} AND ${agentSkills.embedding} IS NOT NULL
      THEN 1.0 - vector_distance_cos(vector32(${agentSkills.embedding}), vector32(${JSON.stringify(vector)}))
      ELSE NULL END` : sql<number | null>`NULL`;
    return where ? db.select({ id: agentSkills.id, versionId: agentSkills.revision, metadata: agentSkills.metadata, workflow: agentSkills.workflow, similarity })
      .from(agentSkills).where(where).limit(500) : [];
  };
  const matches = await rows(true).catch(error => {
    if (!vector) throw error;
    degraded = true;
    return rows(false);
  });
  signal.throwIfAborted();
  const ranked = rankSkills(list ? "" : question, matches.map(row => ({ ...row, name: row.metadata.name })));
  const outcomes = await checkEligibility(db, scope, ranked, access);
  signal.throwIfAborted();
  const eligibleActions = ranked.filter(skill => outcomes.has(skill.id) && !outcomes.get(skill.id));
  const candidates: Candidate[] = access.inspect ? ranked.slice(0, 16).map(skill => ({
    id: skill.id, name: skill.name, score: skill.score, eligible: !outcomes.get(skill.id), reason: outcomes.get(skill.id),
  })) : [];
  return { eligibleActions, candidates, eligibleCount: eligibleActions.length,
    retrievalMs: Math.round(performance.now() - started), embeddingTokens, degraded };
}
