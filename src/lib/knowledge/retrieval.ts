import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DbExecutor as Db } from "../../db/client.js";
import { knowledgeChunks as chunks, knowledgeDocuments as documents, knowledgeSources as sources } from "../../db/schema.js";
import { validateVectors, type KnowledgeEmbedder } from "./embeddings.js";
import type { GeoLocalTrace } from "../geoAgent/localTrace.js";

export type KnowledgeScope = { orgId: string; siteId: string };
export type KnowledgeQuery = KnowledgeScope & {
  question: string; sourceIds?: string[]; documentId?: string; publicOnly?: boolean; includeActionSemantics?: boolean; topK: number; signal?: AbortSignal;
  localTrace?: GeoLocalTrace;
};
const commonWords = new Set(["how", "what", "when", "where", "would", "could", "should", "about", "the", "and", "that", "this", "are", "can", "does", "have", "with", "from", "into", "for", "you", "your", "find", "please", "need", "want", "help", "trying", "just", "show", "mine", "some", "tell"]);

function knowledgeQueryScope(query: KnowledgeScope & { sourceIds?: string[]; documentId?: string; publicOnly?: boolean }) {
  return and(
    eq(sources.orgId, query.orgId), eq(sources.siteId, query.siteId), eq(sources.enabled, true),
    query.publicOnly ? eq(sources.visibility, "public") : undefined,
    query.sourceIds ? inArray(sources.id, query.sourceIds) : undefined,
    query.documentId ? eq(documents.id, query.documentId) : undefined,
    eq(documents.revision, sources.activeRevision),
    sql`NOT EXISTS (SELECT 1 FROM json_each(${sources.excludedKeys}) WHERE value = ${documents.key})`,
  );
}

export async function currentPublicChunk(db: Db, query: KnowledgeScope & { sourceIds?: string[] }, chunkId: string) {
  if (query.sourceIds?.length === 0) return false;
  const [row] = await db.select({ id: chunks.id }).from(sources)
    .innerJoin(documents, eq(documents.sourceId, sources.id)).innerJoin(chunks, eq(chunks.documentId, documents.id))
    .where(and(knowledgeQueryScope({ ...query, publicOnly: true }), eq(chunks.id, chunkId))).limit(1);
  return !!row;
}

export async function retrieveKnowledge(db: Db, embedder: KnowledgeEmbedder | null, query: KnowledgeQuery) {
  if (query.sourceIds?.length === 0) return { matches: [], embeddingTokens: 0 };
  const trace = query.localTrace;
  const started = trace ? performance.now() : 0;
  const fingerprint = trace?.fingerprint(query.question);
  trace?.record("knowledge_start", { query: fingerprint, sources: query.sourceIds, publicOnly: query.publicOnly, topK: query.topK });
  const scope = knowledgeQueryScope(query);
  const select = {
    documentId: documents.id, title: documents.title, url: documents.url, chunkId: chunks.id,
    sourceId: sources.id, heading: chunks.heading, content: chunks.content, key: documents.key, actionSemantics: chunks.actionSemantics,
  };
  const words = [...new Set((query.question.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .filter(word => !commonWords.has(word))
    .map(word => word.length > 4 && !/(?:ss|us|is)$/.test(word)
      ? word.replace(/(?:ches|shes|xes|zes|sses|s)$/, ending => ending.slice(0, ending.length === 1 ? -1 : -2))
      : word))].slice(0, 16);
  const terms = words.map(word => sql`(CASE WHEN instr(lower(${documents.title} || ' ' || coalesce(${chunks.heading}, '')), ${word}) > 0 THEN 2.0 WHEN instr(lower(${chunks.content}), ${word}) > 0 THEN 1.0 WHEN ${query.includeActionSemantics ? 1 : 0} = 1 AND instr(lower(coalesce(${chunks.actionSemantics}, '')), ${word}) > 0 THEN 1.0 ELSE 0.0 END)`);
  const lexical = sql<number>`(${terms.length ? sql.join(terms, sql` + `) : sql`0.0`})`;
  const limit = Math.min(query.topK * 4, 48);
  const model = sql`json_extract(${sources.embeddingKey}, '$[0]')`;
  let embeddingTokens = 0;
  let vector: number[] | undefined;
  if (embedder) {
    const [hasVector] = await db.select({ id: chunks.id }).from(sources)
      .innerJoin(documents, eq(documents.sourceId, sources.id))
      .innerJoin(chunks, eq(chunks.documentId, documents.id))
      .where(and(scope, sql`${model} = ${embedder.key} AND ${chunks.embedding} IS NOT NULL`)).limit(1);
    if (hasVector) {
      const embedStarted = trace ? performance.now() : 0;
      const { vectors, tokens } = await embedder.embed([query.question], query.signal ?? AbortSignal.timeout(25_000));
      validateVectors(vectors, 1, embedder.dimensions);
      embeddingTokens = tokens;
      vector = vectors[0];
      trace?.record("knowledge_embedding", { query: fingerprint, durationMs: Math.round(performance.now() - embedStarted), tokens });
    }
  }
  // Guard evaluation by model before calling the distance function on a stored vector.
  const similarity = vector ? sql<number>`CASE WHEN ${model} = ${embedder!.key} AND ${chunks.embedding} IS NOT NULL
      THEN 1.0 - vector_distance_cos(vector32(${chunks.embedding}), vector32(${JSON.stringify(vector)})) ELSE 0.0 END` : sql<number>`0.0`;
  const base = () => db.select({ ...select, lexical, similarity }).from(sources)
    .innerJoin(documents, eq(documents.sourceId, sources.id))
    .innerJoin(chunks, eq(chunks.documentId, documents.id));
  const [keyword, semantic] = await Promise.all([
    terms.length ? base().where(and(scope, sql`${lexical} >= ${Math.min(2, words.length)}`))
      .orderBy(desc(lexical), chunks.id).limit(limit) : [],
    vector ? base().where(and(scope, sql`(${similarity}) >= 0.48`)).orderBy(desc(similarity), chunks.id).limit(limit) : [],
  ]);

  const ranked = new Map<string, { row: typeof keyword[number]; weight: number }>();
  function rank(rows: typeof keyword, weight: number) {
    rows.forEach((row, index) => {
      const previous = ranked.get(row.chunkId);
      ranked.set(row.chunkId, { row, weight: (previous?.weight ?? 0) + weight / (12 + index) });
    });
  }
  rank(semantic, 1.25);
  rank(keyword, 1);
  const unique = new Set<string>();
  const matches = [...ranked.values()].sort((a, b) => b.weight - a.weight)
    .filter(({ row }) => {
      const key = row.content.replace(/\s+/g, " ").trim();
      if (unique.has(key)) return false;
      unique.add(key);
      return true;
    }).slice(0, query.topK)
    .map(({ row, weight }) => ({
      chunkId: row.chunkId, documentId: row.documentId, sourceId: row.sourceId,
      title: row.title, heading: row.heading, content: row.content, url: row.url, score: weight, actionSemantics: row.actionSemantics,
    }));
  if (trace) {
    const candidate = (row: typeof keyword[number]) => ({ document: row.documentId, chunk: row.chunkId, lexical: row.lexical, similarity: row.similarity });
    trace.record("knowledge_ranked", { query: fingerprint, semanticUsed: !!vector, durationMs: Math.round(performance.now() - started),
      lexical: keyword.map(candidate), semantic: semantic.map(candidate),
      selected: matches.map(match => ({ document: match.documentId, chunk: match.chunkId, score: match.score })) });
  }
  return { matches, embeddingTokens };
}

export type KnowledgeMatch = Awaited<ReturnType<typeof retrieveKnowledge>>["matches"][number];

/** Rehydrate ranked references, never reuse document content after revision or permission changes. */
export async function currentKnowledgeMatches(db: Db, query: KnowledgeScope & { sourceIds?: string[] }, ids: readonly string[]): Promise<KnowledgeMatch[]> {
  if (!ids.length || query.sourceIds?.length === 0) return [];
  const rows = await db.select({ documentId: documents.id, title: documents.title, url: documents.url, chunkId: chunks.id,
    sourceId: sources.id, heading: chunks.heading, content: chunks.content, actionSemantics: chunks.actionSemantics,
  }).from(sources).innerJoin(documents, eq(documents.sourceId, sources.id)).innerJoin(chunks, eq(chunks.documentId, documents.id))
    .where(and(knowledgeQueryScope({ ...query, publicOnly: true }), inArray(chunks.id, [...ids].slice(0, 8))));
  return ids.flatMap((id, index) => {
    const row = rows.find(item => item.chunkId === id);
    return row ? [{ ...row, score: 1 / (12 + index) }] : [];
  });
}

export async function knowledgeRevisionKey(db: Db, query: KnowledgeScope & { sourceIds?: string[] }) {
  if (!query.sourceIds?.length) return "[]";
  const rows = await db.select({ id: sources.id, revision: sources.activeRevision, excluded: sources.excludedKeys,
    enabled: sources.enabled, visibility: sources.visibility }).from(sources)
    .where(and(eq(sources.siteId, query.siteId), eq(sources.orgId, query.orgId), inArray(sources.id, query.sourceIds))).orderBy(sources.id);
  return JSON.stringify(rows);
}


// Resource browsing must use the same published, public knowledge scope as answers.
export async function listPublicResources(db: Db, query: KnowledgeScope & { sourceIds: string[] }) {
  if (!query.sourceIds.length) return [];
  return db.select({ id: documents.id, title: documents.title, url: documents.url })
    .from(sources).innerJoin(documents, eq(documents.sourceId, sources.id))
    .where(knowledgeQueryScope({ ...query, publicOnly: true })).orderBy(documents.title, documents.id).limit(250);
}

export async function readPublicResource(db: Db, query: KnowledgeScope & { sourceIds: string[]; documentId: string }) {
  if (!query.sourceIds.length) return null;
  const rows = await db.select({ id: documents.id, title: documents.title, url: documents.url,
    heading: chunks.heading, content: chunks.content }).from(sources)
    .innerJoin(documents, eq(documents.sourceId, sources.id)).innerJoin(chunks, eq(chunks.documentId, documents.id))
    .where(knowledgeQueryScope({ ...query, publicOnly: true })).orderBy(chunks.position).limit(81);
  if (!rows.length) return null;
  const { id, title, url } = rows[0];
  let remaining = 48000;
  const sections = rows.slice(0, 80).flatMap(({ heading, content }) => {
    if (!remaining) return [];
    const text = content.slice(0, remaining); remaining -= text.length;
    return [{ heading, content: text }];
  });
  return { id, title, url, sections, truncated: rows.length > 80 || remaining === 0 };
}
