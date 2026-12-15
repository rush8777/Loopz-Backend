import { retrieveKnowledge, type KnowledgeQuery } from "../knowledge/retrieval.js";
import type { KnowledgeEmbedder } from "../knowledge/embeddings.js";
import type { DbExecutor as Db } from "../../db/client.js";

export function queryTerms(text: string) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
}

const common = new Set("where what which how should can find help configure guide through locate please want the with and from into you your me".split(" "));

export async function retrieveGeoKnowledge(db: Db, embedder: KnowledgeEmbedder | null, query: KnowledgeQuery,
  retry: boolean, onEmbeddingFailure: () => void) {
  let rounds = 0;
  let extraTimedOut = false;
  if (query.sourceIds?.length === 0) return { matches: [], rounds, extraTimedOut };
  rounds++;
  const initial = await retrieveKnowledge(db, embedder, query).catch(error => {
    query.localTrace?.record("knowledge_retry", { aborted: !!query.signal?.aborted, embeddingConfigured: !!embedder });
    query.signal?.throwIfAborted();
    if (!embedder) throw error;
    onEmbeddingFailure();
    return retrieveKnowledge(db, null, query);
  });
  const goal = [...queryTerms(query.question)].filter(term => !common.has(term));
  const matches = initial.matches;
  const covered = matches.some(item => {
    const text = `${item.title} ${item.heading ?? ""} ${item.content}`.toLowerCase();
    return goal.length > 0 && goal.filter(term => text.includes(term)).length >= Math.ceil(goal.length / 2);
  });
  if (!retry || covered || !goal.length || query.signal?.aborted) return { matches, rounds, extraTimedOut };
  const additional = ["settings", "instructions", "setup"].filter(term => !goal.includes(term));
  if (!additional.length) return { matches, rounds, extraTimedOut };
  const followUp = [...goal.slice(0, 12), ...additional].join(" ");
  const budget = AbortSignal.timeout(500);
  const signal = query.signal ? AbortSignal.any([query.signal, budget]) : budget;
  rounds++;
  const extra = await withinSignal(retrieveKnowledge(db, null, { ...query, question: followUp, topK: 3, signal }), signal)
    .catch(error => {
      query.signal?.throwIfAborted();
      if (!budget.aborted) throw error;
      query.localTrace?.record("knowledge_retry_timeout", { budgetMs: 500 });
      extraTimedOut = true;
      return null;
    });
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const ids = new Set(matches.map(item => item.chunkId));
  const contents = new Set(matches.map(item => normalize(item.content)));
  return { matches: [...matches, ...(extra?.matches ?? []).filter(item => !ids.has(item.chunkId) && !contents.has(normalize(item.content))
    && goal.some(term => `${item.title} ${item.heading ?? ""} ${item.content}`.toLowerCase().includes(term)))], rounds, extraTimedOut };
}

export function withinSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}
