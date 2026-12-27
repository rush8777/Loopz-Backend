# Geo context engine — offline evaluation

## Base and rollout

Backend base `11b862936ab02025e7c164f55a6e617f5e407262`, SDK base
`5da5128ba73a4ed15274117f0a4b6468dca8f704`, Dashboard base
`c86d5b1604ca0b7917e00abe4939c74cbe1be744`, branch
`dev/geo-execution-engine-v2`. The backend is the only production repository
changed. Existing uncommitted local changes were preserved in separate worktrees.

Apply migration `0055_knowledge_full_text` using the existing migration command
before deploying the backend. It backfills an FTS5 index and stable chunk-key
mapping, then maintains them with transaction-local triggers. Validate
FTS5 support and migration duration on a staging Turso database before production
deployment; only the local libSQL adapter has been tested. Existing sources remain
readable and are indexed immediately; their next ordinary sync uses the new
structure-aware chunk format (the embedding/chunk cache format is versioned).
No SDK update, configuration change or new runtime dependency is needed.

- Existing scope, active revision, source visibility, exclusions and tenant joins
  constrain both lexical and hybrid result candidates before limiting. Document
  IDs and chunk-specific citations remain the existing references.
- Preserve heading paths, ordered/nested lists, table cells and paragraph/procedure
  blocks. Oversized blocks split at line/word boundaries with existing budgets.
- FTS5 with Porter/unicode tokenization, BM25 candidate ranking, bounded exact
  title/phrase reranking and the existing reciprocal-rank hybrid fusion.
  Neighbouring numbered-procedure chunks are considered only within the same
  authorized document/section and remaining response budget.
- Four concurrent in-scope fetches, processed in deterministic discovery order.
  Existing SSRF protection, source limits, leases, cancellation and atomic
  revision swap remain unchanged.
- Bulk read cached chunks and batch doc/chunk writes; avoid regenerating
  embeddings for unchanged content. Retain revision invalidation even on
  unchanged resync (security behavior).
- Reuse existing request-level embeddings, scoped evidence references,
  progressive retrieval and agent context clipping. No document evidence can
  confer execution permission.

## Repeat locally (no key needed)

Run from Backend, using a disposable in-memory libSQL database:

```sh
node --import tsx scripts/knowledge-context-eval.ts
KNOWLEDGE_EVAL_SIZES=100 node --import tsx scripts/knowledge-context-eval.ts --synthetic
KNOWLEDGE_EVAL_SIZES=100 node --import tsx scripts/knowledge-context-eval.ts --context
npm test -- tests/knowledge-context.test.ts tests/knowledge.test.ts tests/geo-action-intelligence.test.ts tests/geo-adaptive-retrieval.test.ts tests/geo-execution-policy.test.ts
```

Set `KNOWLEDGE_EVAL_SIZES=100,1000,10000,50000` (default) for the scale
benchmark. Use the same script and fixture dataset copied into the exact V2
base worktree to reproduce the baseline. Dataset: 50 authored feature
definitions, 100 HTML articles (five independently scoped synthetic SaaS
projects), 500 labeled templated question cases (400 answerable, 50
underspecified, 50 unanswerable). Labels are never passed to retrieval or the
provider. These are not 500 independently human-authored questions or an
external/held-out gold dataset. At larger scales, add synthetic administration
documents and use a fixed 20-question positive sample. The test suite separately
covers old/excluded/private/cross-tenant evidence and conflicting active articles,
actual job resync, crawl concurrency, FTS trigger updates/deletion/backfill, and
structure preservation. The local transport simulates fetch responses; no
internet or real SaaS data are needed. Interface HTML fixtures are test-only;
full authoring-through-execution browser flows remain unverified.

### Opt-in live-provider comparison (local environment only)

The same question dataset is used; real embedding requests are made only with
both `--live` and `KNOWLEDGE_LIVE_EVAL=true`. Use an existing
`OPENAI_API_KEY` environment variable or local untracked environment
configuration. No keys are printed or written by the runner.

```sh
KNOWLEDGE_LIVE_EVAL=true KNOWLEDGE_EVAL_SIZES=100 node --import tsx scripts/knowledge-context-eval.ts --live
# Optional real Geo reasoning using approved fixture documents only, no execution:
KNOWLEDGE_LIVE_EVAL=true KNOWLEDGE_EVAL_SIZES=100 KNOWLEDGE_LIVE_AGENT_LIMIT=20 node --import tsx scripts/knowledge-context-eval.ts --live --live-agent
```

Use `OPENAI_MODEL` if desired. The reasoning run uses the existing Geo
orchestration/grounding with no screen consent or execution capability.
It reports citations, decision, model calls, actual provider tokens and latency;
it does not assert that every natural-language answer is correct. Increase
`KNOWLEDGE_LIVE_AGENT_LIMIT` explicitly to 500 to test all questions.
The live embedding run is capped at 1,000 docs to avoid accidental large bills.
Neither live variant was run in Cloud Codex.

## Cloud benchmark results

Same dataset and local libSQL, synthetic query labels. Times in milliseconds;
the scale table below uses a final sequential baseline/optimized run after
regression and build processes completed. The context and synthetic embedding
measurements were separate earlier runs; cloud workload varied. Treat timing
ratios as indicative, not a production SLA.
No live tokens or API calls.

| Metric | V2 base | Optimized |
|---|---:|---:|
| Extraction structure checks | 250/350 | 350/350 |
| Extraction 100 articles (ms, one run) | 57.51 | 198.98 |
| Top-1 lexical (answerable) | 394/400 | 400/400 |
| Any relevant document @5 | 400/400 | 400/400 |
| All labeled documents @5 | 400/400 | 400/400 |
| Unanswerable with no results | 50/50 | 50/50 |
| Underspecified queries with multiple candidates | 11/50 | 47/50 |
| Raw result payload mean characters | 1,318 | 1,514 |
| Estimated tokens (characters/4) | 330 | 379 |
| Context assembly: all expected evidence | 395/400 | 400/400 |
| Actual assembled context mean bytes | 1,127 | 1,259 |
| Context assembly median / p95 (500) | 3.36 / 13.21 | 4.24 / 19.13 |
| Synthetic hash embedding hybrid top-1 | 358/400 | 361/400 |
| Synthetic hash calls (index & query) | 505 | 505 |

The negative-case metric is a retrieval outcome, not a hallucination test;
multiple candidates are an ambiguity signal, not proof of a good clarification.
Greater payload size reflects intact evidence and more candidates; no claim
of live token reduction. The non-semantic local hash embeddings are **not**
representative of any real embedding provider.

| Active docs | Base median / p95 | Optimized median / p95 | Base cumulative index ms | Optimized cumulative index ms |
|---:|---:|---:|---:|---:|
| 100 | 1.67 / 4.21 | 1.57 / 3.07 | 31.69 | 20.79 |
| 1,000 | 2.67 / 5.60 | 1.25 / 1.60 | 129.38 | 79.66 |
| 10,000 | 11.63 / 16.58 | 1.36 / 2.81 | 1,042.66 | 709.51 |
| 50,000 | 72.01 / 91.57 | 1.42 / 1.96 | 5,395.02 | 4,490.83 |

Index timing is extraction/chunk preparation and DB insertion using real schema
and triggers, not a crawl of 50k websites or live embeddings. The real worker
is exercised in regression tests using the five-domain fixture adapter (ERP
sync and resync), while scale uses bulk fixture ingestion. The final sequential
run observed ~9,268 vs ~11,134 documents/s cumulative indexing throughput,
but a busier earlier pair observed 6,283 vs 18,400 ms at 50k. The write-side
performance is variable; no consistent ingestion speedup is established.
Extraction took longer in the final run; improved structure is the benefit. Hybrid still scans stored vectors
using existing libSQL cosine distance; no ANN index or paid semantic evaluation.
Broader enterprise knowledge accuracy, multilingual synonyms, semantic
contradiction adjudication, and provider latency remain to be validated.

## Bundle sizes

Comparing V1 `dc8ec2ee0a7163ae6e83917f637c155924d97623` against V2 via
GitHub compare shows SDK changes only to integration tests; committed assets
identical. This backend-only change has no SDK runtime modifications.
Sizes in bytes, gzip level 9 with deterministic timestamp; V1 = V2 = optimized.

| Bundle | Raw | Raw gzip | Minified | Minified gzip |
|---|---:|---:|---:|---:|
| Core | 86,730 | 21,298 | 49,649 | 15,471 |
| Geo | 323,766 | 151,442 | 267,057 | 144,315 |
| Execute | 15,731 | 4,357 | 9,596 | 3,572 |
| Interface | 38,306 | 9,919 | 20,372 | 7,517 |
| Scanner | 78,474 | 20,710 | 49,159 | 16,817 |

All existing authorization, screen consent and runtime flows are unchanged in code.
The two Chromium integration tests were attempted, but the required browser
binary is missing in the environment. No browser verification is claimed.


## Regression results

- Backend full base suite: 745 passed / 6 skipped. Final full suite: 749
  passed / 6 skipped. Final focused suite: 67 passed / 1 skipped (the opt-in
  live provider case). New context-engine cases: 4/4 passed.
- Backend, SDK and Dashboard production builds succeeded. All five listed SDK
  raw/minified file sizes matched the committed baseline after rebuilding.
- SDK full suite: 553 passed / 16 failed; Dashboard full suite: 368 passed /
  11 failed. These are on unchanged SDK/Dashboard production sources at the
  fetched V2 base; the knowledge engine introduces no changes to either repo.
  Previous V2 verification also documented pre-existing failures. No test
  assertions were weakened or skipped to conceal a backend regression.
- Browser integration: two attempted, two failed to launch Chromium because
  the executable was not installed. No interaction results are inferred.
