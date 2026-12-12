import { validateVectors, type KnowledgeEmbedder } from "../knowledge/embeddings.js";

export function requestEmbeddings(embedder: KnowledgeEmbedder | null, requestSignal: AbortSignal) {
  const requests = new Map<string, ReturnType<KnowledgeEmbedder["embed"]>>();
  const usage = { calls: 0, tokens: 0, failed: false };
  const stop = new AbortController();
  const signal = AbortSignal.any([requestSignal, stop.signal, AbortSignal.timeout(20_000)]);
  const shared: KnowledgeEmbedder | null = embedder && {
    key: embedder.key, dimensions: embedder.dimensions,
    async embed(texts, consumerSignal) {
      consumerSignal.throwIfAborted();
      const key = JSON.stringify(texts);
      let pending = requests.get(key);
      if (!pending) {
        if (usage.failed) throw new Error("Embedding provider unavailable for this request");
        usage.calls++;
        pending = Promise.resolve().then(() => embedder.embed(texts, signal)).then(result => {
          signal.throwIfAborted();
          usage.tokens += result.tokens;
          validateVectors(result.vectors, texts.length, embedder.dimensions);
          return result;
        }).catch(error => { usage.failed = true; throw error; });
        requests.set(key, pending);
      }
      let abort: (() => void) | undefined;
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(consumerSignal.reason);
        consumerSignal.addEventListener("abort", abort, { once: true });
      });
      return Promise.race([pending, interrupted]).finally(() => {
        if (abort) consumerSignal.removeEventListener("abort", abort);
      });
    },
  };
  return { embedder: shared, usage, finish: () => stop.abort() };
}
