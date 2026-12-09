import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { interfaceEmbeddings } from "../../db/schema.js";
import { withinSignal } from "../geoAgent/adaptiveRetrieval.js";
import { validateVectors, type KnowledgeEmbedder } from "../knowledge/embeddings.js";
import { sameWithTypo } from "../skills/ranking.js";
import type { InterfaceElement } from "./contracts.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const common = new Set("a an the my our i you do is are it of to in by and this that for can could would how what where please help me want need".split(" "));

export function descriptionBasis(element: InterfaceElement) {
  return digest([element.label, element.role, element.category, element.container, element.parentLabel,
    element.destination, element.description]).slice(0, 32);
}

export function currentSemantics(element: InterfaceElement) {
  return element.semantic && element.semantic.basis === descriptionBasis(element) ? element.semantic : undefined;
}

export function genericDescription({ label, role, description }: InterfaceElement) {
  const text = description.trim().replace(/\.$/, "").toLowerCase();
  return !text || text === `${role} labeled ${label}`.toLowerCase();
}

export function needsDescription(element: InterfaceElement) {
  return !element.descriptionEdited && (genericDescription(element) || !!element.semantic && !currentSemantics(element));
}

export function canEnrich(element: InterfaceElement) {
  return element.readable && needsDescription(element);
}

export function evidenceDescription(element: InterfaceElement) {
  return genericDescription(element) || element.semantic && !currentSemantics(element) ? "" : element.description;
}

export const interfaceTerms = (text: string) =>
  [...new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter(word => !common.has(word)).slice(0, 40);

export function lexicalInterfaceRank(terms: string[], text: string) {
  const available = interfaceTerms(text);
  return terms.reduce((score, word) => score + (available.includes(word) ? 3
    : word.length > 3 && available.some(candidate => sameWithTypo(word, candidate)) ? 1 : 0), 0);
}

export function strongInterfaceMatch(terms: string[], element: InterfaceElement) {
  const label = interfaceTerms(element.label);
  const direct = label.length === 1 ? terms.length === 1 && terms[0] === label[0]
    : label.length > 1 && label.every(word => terms.some(term => term === word || sameWithTypo(term, word)));
  return direct || (currentSemantics(element)?.goals ?? []).some(goal => {
    const words = interfaceTerms(goal);
    return words.length >= 2 && words.every(word => terms.includes(word));
  });
}

export function elementRank(terms: string[], element: InterfaceElement, context = "") {
  return lexicalInterfaceRank(terms, element.label) * 3
    + lexicalInterfaceRank(terms, [evidenceDescription(element), element.role, element.parentLabel, context].filter(Boolean).join(" "))
    + lexicalInterfaceRank(terms, currentSemantics(element)?.goals.join(" ") ?? "");
}

function embeddingText(element: InterfaceElement) {
  const semantic = currentSemantics(element);
  return semantic && [element.label, element.parentLabel, element.description, ...semantic.goals].filter(Boolean).join("\n");
}

export function interfaceFingerprint(pageId: string, element: InterfaceElement, model: string) {
  const text = embeddingText(element);
  return text && digest(["interface-v1", pageId, model, text]);
}

const fingerprintsIn = (keys: string[]) =>
  sql`${interfaceEmbeddings.fingerprint} IN (SELECT value FROM json_each(${JSON.stringify(keys)}))`;

export async function indexInterfaceSemantics(db: Db, embedder: KnowledgeEmbedder | null, pageId: string,
  elements: InterfaceElement[], protectedElements: InterfaceElement[], signal: AbortSignal) {
  if (!embedder || !elements.length) return;
  const keys = new Map<string, string>();
  for (const element of elements) {
    const fingerprint = interfaceFingerprint(pageId, element, embedder.key);
    if (fingerprint) keys.set(fingerprint, embeddingText(element)!);
  }
  const existing = await db.select({ fingerprint: interfaceEmbeddings.fingerprint }).from(interfaceEmbeddings)
    .where(fingerprintsIn([...keys.keys()]));
  existing.forEach(row => keys.delete(row.fingerprint));
  if (!keys.size) return;

  const { vectors } = await withinSignal(embedder.embed([...keys.values()], signal), signal);
  validateVectors(vectors, keys.size, embedder.dimensions);
  const now = new Date();
  const rows = [...keys.keys()].map((fingerprint, index) => ({ pageId, fingerprint, vector: vectors[index], createdAt: now }));
  await db.insert(interfaceEmbeddings).values(rows).onConflictDoNothing();

  // Keep approved and draft vectors as well as recent suggestions awaiting review.
  const keep = protectedElements.flatMap(element => interfaceFingerprint(pageId, element, embedder.key) ?? []);
  await db.delete(interfaceEmbeddings).where(and(eq(interfaceEmbeddings.pageId, pageId),
    sql`${interfaceEmbeddings.createdAt} < ${new Date(now.getTime() - 7 * 86_400_000).getTime()}`,
    sql`NOT (${fingerprintsIn(keep)})`));
}

type Candidate = { pageId: string; element: InterfaceElement };
export function interfaceSemanticSearch(db: Db, embedder: KnowledgeEmbedder | null) {
  let semanticCalls = 0;
  const queryCache = new Map<string, Promise<number[]>>();
  return async (query: string, candidates: Candidate[], signal: AbortSignal) => {
    const scores = new Map<InterfaceElement, number>();
    if (!embedder || !interfaceTerms(query).length) return scores;
    const keys = new Map<string, InterfaceElement[]>();
    for (const candidate of candidates) {
      const key = interfaceFingerprint(candidate.pageId, candidate.element, embedder.key);
      if (key) {
        const matches = keys.get(key) ?? [];
        matches.push(candidate.element);
        keys.set(key, matches);
      }
      if (keys.size === 1024) break;
    }
    if (!keys.size) return scores;

    const budget = AbortSignal.any([signal, AbortSignal.timeout(450)]);
    try {
      const normalized = query.trim().slice(0, 300);
      let vector = queryCache.get(normalized);
      if (!vector) {
        if (semanticCalls >= 1) return scores;
        const [available] = await withinSignal(db.select({ fingerprint: interfaceEmbeddings.fingerprint })
          .from(interfaceEmbeddings).where(fingerprintsIn([...keys.keys()])).limit(1), budget);
        if (!available) return scores;
        vector = queryCache.get(normalized);
        if (!vector) {
          if (semanticCalls >= 1) return scores;
          semanticCalls++;
          vector = embedder.embed([normalized], budget).then(result => {
            validateVectors(result.vectors, 1, embedder.dimensions);
            return result.vectors[0];
          });
          queryCache.set(normalized, vector);
        }
      }
      const values = await withinSignal(vector, budget);
      const similarity = sql<number>`1.0 - vector_distance_cos(vector32(${interfaceEmbeddings.vector}), vector32(${JSON.stringify(values)}))`;
      const matches = await withinSignal(db.select({ fingerprint: interfaceEmbeddings.fingerprint, similarity })
        .from(interfaceEmbeddings).where(and(fingerprintsIn([...keys.keys()]), sql`(${similarity}) >= 0.52`))
        .orderBy(desc(similarity)).limit(24), budget);
      for (const match of matches) {
        for (const element of keys.get(match.fingerprint) ?? []) scores.set(element, 6 + 18 * (match.similarity - 0.52));
      }
    } catch { signal.throwIfAborted(); }
    return scores;
  };
}
