import { reviewExecutionScope } from "./execution.js";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import type { Db, DbExecutor } from "../../db/client.js";
import { agentSkills, experiences, experienceVersions, sites } from "../../db/schema.js";
import type { KnowledgeScope } from "../knowledge/retrieval.js";
import { validateVectors, type KnowledgeEmbedder } from "../knowledge/embeddings.js";
import type { SkillRegistration, SkillMetadata, NaturalLanguageSkill } from "./contracts.js";

export const skillScope = (scope: KnowledgeScope) => and(eq(agentSkills.orgId, scope.orgId), eq(agentSkills.siteId, scope.siteId));
export const skillText = (metadata: SkillMetadata, entryPath?: string | null) => [metadata.name, metadata.description, ...metadata.intentExamples, ...metadata.keywords, ...(entryPath ? [entryPath] : [])].join("\n");
const workflowText = (workflow: NaturalLanguageSkill) =>
  [skillText(workflow.metadata), workflow.instructions, workflow.expectedOutcome].join("\n");
const hashOf = (value: string) => createHash("sha256").update(value).digest("hex");

export async function currentGuide(db: DbExecutor, scope: KnowledgeScope, guideId: string) {
  const [row] = await db.select({ guide: experiences, version: experienceVersions }).from(experiences)
    .innerJoin(sites, and(eq(sites.id, experiences.siteId), eq(sites.orgId, scope.orgId)))
    .innerJoin(experienceVersions, and(eq(experienceVersions.id, experiences.publishedVersionId), eq(experienceVersions.experienceId, experiences.id)))
    .where(and(eq(experiences.id, guideId), eq(experiences.siteId, scope.siteId), eq(experiences.kind, "guide"),
      eq(experiences.status, "published"), eq(experienceVersions.state, "published"))).limit(1);
  return row;
}

/** Call in the same transaction that verified the current published pointer. */
export async function registerSkill(db: DbExecutor, scope: KnowledgeScope, guideId: string, versionId: string, registration: SkillRegistration, entryPath: string | null = null) {
  const where = and(skillScope(scope), eq(agentSkills.guideId, guideId));
  const [existing] = await db.select().from(agentSkills).where(where).limit(1);
  const now = new Date();
  if (!registration.enabled) {
    if (existing?.enabled) {
      await db.update(agentSkills).set({ enabled: false, revision: randomUUID(), leaseId: null, leaseUntil: null, updatedAt: now }).where(where);
    }
    return;
  }
  const metadata = registration.metadata!;
  const contentHash = hashOf(skillText(metadata, entryPath));
  if (existing?.guideVersionId === versionId && existing.enabled && existing.indexState !== "failed"
    && JSON.stringify(existing.metadata) === JSON.stringify(metadata)) return;

  const reusable = existing?.indexState === "ready" && existing.contentHash === contentHash;
  const data = {
    guideVersionId: versionId, entryPath, metadata, contentHash, enabled: true, revision: randomUUID(), updatedAt: now,
    indexState: reusable ? "ready" as const : "pending" as const,
    embedding: reusable ? existing!.embedding : null,
    embeddingKey: reusable ? existing!.embeddingKey : null,
    leaseUntil: null, leaseId: null,
  };
  await db.insert(agentSkills).values({ ...data, ...scope, guideId, createdAt: now })
    .onConflictDoUpdate({ target: agentSkills.guideId, set: data, setWhere: where });
}

export async function listSkills(db: Db, scope: KnowledgeScope) {
  const rows = await db.select({
    id: agentSkills.id, revision: agentSkills.revision, guideId: agentSkills.guideId, guideVersionId: agentSkills.guideVersionId,
    metadata: agentSkills.metadata, entryPath: agentSkills.entryPath, enabled: agentSkills.enabled, state: agentSkills.indexState, updatedAt: agentSkills.updatedAt,
    workflow: agentSkills.workflow, draft: agentSkills.workflowDraft, draftRevision: agentSkills.draftRevision,
    guideState: experiences.status, currentVersion: experiences.publishedVersionId,
  }).from(agentSkills).leftJoin(experiences, eq(experiences.id, agentSkills.guideId))
    .where(skillScope(scope)).orderBy(asc(agentSkills.updatedAt), asc(agentSkills.id)).limit(1000);
  return rows.map(({ guideState, currentVersion, ...skill }) => ({
    schemaVersion: 1 as const, type: skill.guideId ? "guide" as const : "natural_language" as const, ...skill,
    status: !skill.enabled ? !skill.guideId && !skill.workflow ? "draft" as const : "disabled" as const
      : skill.guideId && (guideState !== "published" || currentVersion !== skill.guideVersionId) ? "unavailable" as const : skill.state,
  }));
}

/** Claim one version with a lease. A late provider result cannot overwrite a new revision. */
export async function processSkillIndex(db: Db, embedder: KnowledgeEmbedder | null, shutdown: AbortSignal) {
  shutdown.throwIfAborted();
  const now = new Date();
  const needsVector = embedder ? and(eq(agentSkills.indexState, "ready"), or(isNull(agentSkills.embeddingKey), ne(agentSkills.embeddingKey, embedder.key))) : undefined;
  const pending = and(or(eq(agentSkills.indexState, "pending"), needsVector), eq(agentSkills.enabled, true),
    or(isNull(agentSkills.leaseUntil), lt(agentSkills.leaseUntil, now)));
  const next = db.select({ id: agentSkills.id }).from(agentSkills)
    .leftJoin(experiences, and(eq(experiences.id, agentSkills.guideId), eq(experiences.publishedVersionId, agentSkills.guideVersionId), eq(experiences.status, "published")))
    .where(and(pending, or(isNotNull(experiences.id), isNotNull(agentSkills.workflow)))).orderBy(asc(agentSkills.updatedAt)).limit(1);
  const leaseId = randomUUID();
  const [claimed] = await db.update(agentSkills).set({ leaseUntil: new Date(now.getTime() + 60_000), leaseId })
    .where(and(pending, inArray(agentSkills.id, next))).returning();
  if (!claimed) return false;
  const lease = and(eq(agentSkills.id, claimed.id), eq(agentSkills.revision, claimed.revision), eq(agentSkills.leaseId, leaseId));
  try {
    const result = embedder ? await embedder.embed([claimed.workflow ? workflowText(claimed.workflow) : skillText(claimed.metadata, claimed.entryPath)], AbortSignal.any([shutdown, AbortSignal.timeout(20_000)])) : null;
    if (result && embedder) validateVectors(result.vectors, 1, embedder.dimensions);
    shutdown.throwIfAborted();
    await db.update(agentSkills).set({
      indexState: "ready", embedding: result?.vectors[0] ?? null, embeddingKey: embedder?.key ?? null,
      indexTokens: result?.tokens ?? 0, leaseUntil: null, leaseId: null, updatedAt: new Date(),
    }).where(lease);
  } catch {
    if (shutdown.aborted) {
      await db.update(agentSkills).set({ leaseUntil: null, leaseId: null }).where(lease);
    } else {
      await db.update(agentSkills).set({ indexState: "failed", leaseUntil: null, leaseId: null, updatedAt: new Date() }).where(lease);
    }
  }
  return true;
}

export async function createWorkflowSkill(db: Db, scope: KnowledgeScope, draft: NaturalLanguageSkill) {
  const now = new Date();
  const [row] = await db.insert(agentSkills).values({
    ...scope, revision: randomUUID(), draftRevision: randomUUID(), workflowDraft: draft,
    metadata: draft.metadata, contentHash: "", indexState: "pending", enabled: false, createdAt: now, updatedAt: now,
  }).returning({ id: agentSkills.id });
  return row.id;
}

type WorkflowMutation =
  | { action: "save"; draftRevision: string; draft: NaturalLanguageSkill }
  | { action: "publish" | "disable" | "delete"; draftRevision: string };

export async function mutateWorkflowSkill(db: DbExecutor, scope: KnowledgeScope, id: string, input: WorkflowMutation,
  reviews?: Parameters<typeof reviewExecutionScope>[3]) {
  const where = and(skillScope(scope), eq(agentSkills.id, id), isNull(agentSkills.guideId));
  const [skill] = await db.select().from(agentSkills).where(where).limit(1);
  if (!skill) return 404;
  if (input.draftRevision !== skill.draftRevision) return 409;
  const current = and(where, eq(agentSkills.draftRevision, input.draftRevision));
  if (input.action === "delete") {
    const deleted = await db.delete(agentSkills).where(current).returning({ id: agentSkills.id });
    return deleted.length ? 200 : 409;
  }
  const update = async (patch: Partial<typeof agentSkills.$inferInsert>) => {
    const updated = await db.update(agentSkills).set({ ...patch, draftRevision: randomUUID(), updatedAt: new Date() })
      .where(current).returning({ id: agentSkills.id });
    return updated.length ? 200 : 409;
  };
  if (input.action === "save") return update({
    workflowDraft: input.draft, ...(!skill.workflow && { metadata: input.draft.metadata }),
  });
  if (input.action === "disable") return update({
    enabled: false, revision: randomUUID(), leaseId: null, leaseUntil: null,
  });

  const saved = skill.workflowDraft;
  const draft = saved?.mode === "execute" ? await reviewExecutionScope(db, scope, saved, reviews) : saved;
  if (!draft) return 422;
  const contentHash = hashOf(workflowText(draft));
  const indexed = skill.contentHash === contentHash && skill.indexState === "ready";
  return update({
    workflow: { ...draft, evidence: undefined }, metadata: draft.metadata, enabled: true, revision: randomUUID(), contentHash,
    indexState: indexed ? "ready" : "pending", embedding: indexed ? skill.embedding : null,
    embeddingKey: indexed ? skill.embeddingKey : null, leaseUntil: null, leaseId: null,
  });
}
