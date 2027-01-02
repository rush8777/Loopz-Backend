# Geo Execution Engine V4: implementation and performance evaluation

**Status:** development branch, offline-validated; not production-ready or independently validated against a live provider. All V4 work starts at the explicitly requested V2 commits, not V3. Original V4 is preserved as a separate commit for reproducibility.

| Repository | Exact V2 base | Original V4 GitHub commit |
|---|---|---|
| Backend | c6e4f55c5ca0fef6d23fd30febbff5a5aed378fc | 43bbb1f1a1d21414a4252bb2522cf592609dd664 |
| SDK | 6c28c068b17d78c3e039aaddc543d97302d6ea87 | 56a555bbbb9838f1c9fac2431072aad6973f0f2b |
| Dashboard | 9c8c895c12b7e32e31fdabe88185a938e0d9901c | 9989290e3468c0ee70bc44f0221566f8ee43f368 |

V3 was held: its remote heads remained ec9ad12675878c2fb255e256c45130a94c0d6d51 (Backend), a4d32c2e90cba88a77ae58ac77e74a999512a5af (SDK) and 23e7f8e3553382dd441c31a10cca2f9be914f3ff (Dashboard). Neither branch was merged into V4.

## Architecture and workflows

| V2 | V4 / optimization |
|---|---|
| Plan verified control/skill steps before dispatch; fixed six-step inline workflow ceiling | Optional live task offer, original objective preserved, fresh observation → next decision → risk/policy → one-use claim → local verification → next observation. Configurable 1–100 action/model budgets and timeout, loop detection, clarification, manual review, cancellation and conservative recovery. |
| Reviewed controls/registered page navigation are the usual grounding | Authorized unscanned static routes, native/accessibility semantics, contextual parent labels, state, current select options, exact target identity; no custom Movcues attribute required. |
| Existing per-control authorization and inherited reviewed permissions | Explicit website route opt-in, low/moderate category switches, draft-only route attestation; existing page/element restrictions override. High/critical/unknown effects stay manual. |
| Repeated interface catalog and planning | Short-lived DOM candidate cache, focus ranking, ticket-bound deltas, same-route scoped knowledge refs, compact next-action JSON, validated inline offer, up to 12 independent draft value actions with fresh structural fingerprint and authorization for every claim. |
| Separate screen ticket request after every local verified action | Verified result transaction returns the next one-use observation ticket, with legacy fallback and consent validation. Cross-route arrival continues via existing task endpoint. |

**Retained:** original Geo dock, virtual cursor, screen consent, task controller, scanner, semantic reader, element registry, knowledge retrieval/enrichment, published Guides and Skills, permission records, tenant scope and claim/result protocol. No parallel knowledge index or separate SDK runtime, and no DB migration (existing JSON columns now store bounded live state and consent-scoped observation cache). Existing approved workflow planning remains for backward compatibility; the fixed six-step restriction remains only on legacy inline workflow proposals, not live tasks. Full removal of the legacy planner is intentionally not claimed.

**Admin:** Geo Agent → Settings → Advanced enables the live website policy, static route area(s), low/moderate permissions, draft-only attestation and budgets. Existing page and control exceptions remain. Effective category restrictions come from backend policy. Current high/critical/unknown categories are manual, not configurable automatic dispatch.

**Visitor:** request an action, approve execution/screen access, observe Geo operating through the existing dock and cursor. On uncertain, unauthorized, final consequential or not fully provable outcomes, the dock asks for review, clarification or takeover rather than claiming success. A site-level consent remains necessary across routes.

## Authorization and execution

The model proposes a bounded action; it is not the authority. Backend independently checks tenant/site/visitor, policy revision, route restrictions, original visitor-provided values, risk, exclusions and target structure. The SDK checks target identity again against the current visible, enabled, unique DOM, before mutation and after interaction. Claim and screen tickets are one-use, expiry limited, scope bound. Delta bases must match the same current consent, task, page revision, prior ticket and current ticket; missing or mismatched bases and duplicate IDs are rejected. The observation cache is not dispatch authority. Fresh structural changes abandon queued deterministic actions and force reconsideration. The engine will not blindly click unknown controls or retry an uncertain action.

**Capabilities:** same-origin static navigation, native typing/clearing, native select and checkbox/radio, supported ARIA-expanded buttons/comboboxes, tabs and options, conditional reveals, automatic scroll-to-target and local outcome verification. Tested real native HTML, React controlled fields and Vue reactive fields. **Boundaries:** no general arbitrary click/drag/hover/keyboard agent, arbitrary dynamic/query/hash navigation, iframe/shadow-root/cross-origin execution or full Playwright parity. Browser DOM cannot prove event-handler side effects: draft-only route attestation is required, known autosave and persistent controls are blocked, and consequential operations are human-controlled. High-risk automated confirmation/dispatch is not implemented. Broader business completion requires visitor review, while exact verified navigation can complete automatically. SDK checks do not sandbox customer site code. Dynamic conditional rendering is supported within the bounded observation timeout; exceptionally large single-page control sets can fail closed. Only the recent 100 receipts are retained (task max 100 actions).

## V2 vs original V4 unscanned navigation (identical scripted protocol)

Four synthetic route-chain fixtures named ERP, CRM, project management and cloud management: 5, 10, 20, 32 actions. These are not full, live SaaS business tasks.

- V2: 0/4 complete, 0 dispatched actions; all declined because there was no scanned/registered plan.
- Original V4: 4/4 complete, 67 correct verified actions, zero incorrect claims; 63 next-action model calls (the final exact navigation is deterministic). First claim 179/82/51/66 ms; total 368/447/797/1,539 ms respectively. V2 decline latency is not completion latency and cannot be compared as speedup.
- Mock provider reported fixed usage (4,410 input / 945 output reasoning tokens); these are fixture counters, not measured actual tokens. The optimization benchmark below uses a tokenizer instead.

## Original V4 vs optimized V4: measured draft tasks

Identical Fastify injection and file-backed libSQL fixtures: 72 ordinary controls, 5/10/20/32 independent authorized draft fields, exact same visitor objective and mock model decision logic (uses the variant's advertised batch budget). A human-review event is simulated after verified preparation. All 4/4 tasks and all 67 claims correct on both; no incorrect claims, unnecessary clarification, or guidance fallback in this particular fixture. Fifth adversarial case disables the next field after the first action; both versions reject the old ticket and stop before the disabled target, with optimized V4 explicitly invalidating the speculative queue.

Token counts use the pinned dev-only `gpt-tokenizer` encoding over actual serialized system/messages/tools and planner prompt + output. These are reproducible **offline tokenized counts**, not live provider billing, true cache hits, or long-context reasoning tokens. Both initial offer and subsequent reasoning included. Timing is local pipeline time with no real model network delay; single sequential runs, no statistical claim about production latency. Request counts exclude the initial message, which is identical one HTTP request in both variants.

| Requested actions | Model calls before → after | Input tokens before → after | First claim ms | Total task ms | Action median / p95 ms | Requests before → after |
|---:|---:|---:|---:|---:|---:|---:|
| 5 | 5 → 3 | 16,019 → 7,226 | 354 → 206 | 663 → 395 | 54/115 → 34/92 | 26 → 21 |
| 10 | 6 → 3 | 20,075 → 7,332 | 111 → 96 | 590 → 392 | 44/66 → 27/54 | 46 → 36 |
| 20 | 8 → 4 | 28,656 → 10,082 | 205 → 83 | 1,951 → 556 | 38/362 → 22/33 | 86 → 66 |
| 32 | 11 → 5 | 41,356 → 12,997 | 105 → 91 | 2,218 → 1,087 | 38/129 → 24/43 | 134 → 102 |
| Aggregate | 30 → 15 | 106,106 → 37,637 | median 158 → 93.5 | 5,422 → 2,430 | — | 292 → 225 |

- Input −64.5%; output 1,559 → 1,229 (−21.2%); model calls −50%; request count −22.9%; total local elapsed −55.2%; median first claim −40.8%. Observation bytes 857,396 → 66,729 (−92.2%). Optimized context assembly totals 0.24–0.48 ms per task in these runs; retrieval is nearly zero because this case has no knowledge sources; actual retrieval benchmark below.
- Example cost sensitivity, **not a provider price**: at $1 / million input and $5 / million output tokens, average per successful fixture task $0.02848 → $0.01095 (−61.6%); substitute your provider's actual rates and cache pricing. Embedding charges, hidden reasoning and infrastructure excluded.
- The 50% call reduction is specific to independently preparable sequences. A novel cross-page navigation path still needs reasoning when next steps are genuinely unfamiliar. No provider cache-hit or live-provider throughput claims.

### Chromium observation scale

Identical browser fixture across 10, 50 and 105 simulated routes (42 draft fields per route, plus submit and layout markup; 4,410 controls across the largest suite). Three captures per route: cold initial, unchanged warm, disabled input changed. Actual Chromium, isolated sequential runs. Medians/p95 capture ms, median payload bytes; baseline time-budget failures logged, not silently discarded.

| Pages | Cold ms (before → after) | Warm ms (before → after) | Changed ms (before → after) | Warm bytes | Changed bytes |
|---:|---|---|---|---|---|
| 10 | 29.6/73.2 → 27.2/50.5 | 12.3/23.7 → 0.3/0.7 | 12.3/20.4 → 12.3/23.8 | 8,955 → 233 | 8,956 → 437 |
| 50 | 21.6/46 → 21.8/36.4 | 9.3/17.6 → 0.2/0.4 | 9/24.4 → 8.8/14.4 | 8,956 → 234 | 8,957 → 438 |
| 105 | 20.8/40 → 21.9/30.2 | 9.5/23.9 → 0.3/0.5 | 9.5/19.3 → 8.9/15.1 | 8,956 → 234 | 8,957 → 438 |

For 105 pages warm median capture −96.8% and payload −97.4%. Cold median has no improvement at 105 pages; JavaScript DOM enumeration and visibility checks still dominate dirty captures. Median warm serialization 0.1–0.2 ms before vs 0 (timer resolution) after. 4/165 original V4 pages had at least one incomplete observation; 0/165 optimized in the sequential run (all 495 captures complete); under parallel test contention the 70 ms scan budget also caused occasional incomplete optimized captures, which fail closed. Real browser 8-action native fixture passed; the 0.3–0.6 s user-facing cursor/interaction timings are deliberately retained, not optimized away. React and Vue frameworks each verified three local actions with controlled state and no submission. This is observation/adapter testing, not a full deployed SaaS integration across 105 pages.

### Knowledge fixture: 50,000 persisted documents

Existing hybrid retrieval, synthetic six-dimensional vectors representing known topics (not a trained or live embedding model), ten exact/synonym queries, stale/excluded/private documents included, all permission filters verified.

| Retrieval mode | Top-1 / top-3 correct | Cold median/p95 ms | Warm revision + scoped ref rehydrate median/p95 ms |
|---|---:|---:|---:|
| Lexical (original V4 live planner) | 6/10 / 6/10 | 1.74/7.86 | 0.91/1.97 |
| Existing hybrid (optimized live planner when embedder configured) | 10/10 / 10/10 | 134.81/167.99 | 1.61/8.91 |

Hybrid improves this synthetic synonym set but cold vector search is expensive; no live retrieval accuracy is inferred. This benchmark exercises the shared retrieval methods directly, not a complete task with 50,000 docs. Both V4 versions already use task-scoped refs; optimized retrieval refreshes them by source revision, route, relevant headings/containers and clarifications, uses configured hybrid embeddings, and rehydrates current permission-filtered refs rather than caching raw documents. Initial lexical and vector result ranking already use the same shared engine. Truly independent browser capture/knowledge prefetch, dirty-subtree incremental rescanning, and provider streaming/reasoning-effort comparison remain future optimization work.

### SDK sizes (bytes, Python gzip with mtime=0)

| Asset | V2 raw/gzip | Original V4 raw/gzip | Optimized V4 raw/gzip |
|---|---|---|---|
| sdk.js | 86,910 / 21,330 | 86,910 / 21,330 | 86,910 / 21,330 |
| sdk.min.js | 49,756 / 15,499 | 49,756 / 15,499 | 49,756 / 15,499 |
| sdk-geo-agent.js | 323,809 / 151,453 | 323,809 / 151,453 | 324,570 / 151,622 |
| sdk-geo-agent.min.js | 267,092 / 144,321 | 267,092 / 144,321 | 267,549 / 144,465 |
| sdk-interface.js (lazy) | 38,333 / 9,959 | 47,320 / 12,002 | 51,015 / 12,913 |
| sdk-interface.min.js (lazy) | 20,393 / 7,549 | 25,474 / 9,125 | 27,589 / 9,825 |
| sdk-geo-execution.js (lazy) | 15,731 / 4,357 | 19,794 / 4,953 | 19,794 / 4,953 |
| sdk-geo-execution.min.js (lazy) | 9,596 / 3,572 | 11,833 / 4,030 | 11,833 / 4,030 |

Core bytes exactly unchanged. Geo agent minified gzip +144 bytes vs original V4; lazy reader minified gzip +700 bytes. Hashed distribution chunks regenerated by existing build.

## Reproduction

- Backend: `npm ci && npm run build` then `npx vitest run tests/geo-execution-v4-loop.test.ts tests/geo-execution-v4-risk.test.ts tests/geo-live-delta.test.ts tests/geo-live-performance.test.ts tests/geo-live-knowledge-scale.test.ts --reporter=verbose`.
- SDK: `npm ci && npm run build`; `npm ci --prefix tests/learning` for React/Vue fixture; `npx playwright install chromium` if needed; `npx playwright test tests/browser/geo-live-v4.spec.ts tests/browser/geo-live-performance.spec.ts tests/browser/geo-live-frameworks.spec.ts --project=chromium --workers=1`. Run baseline and optimized sequentially: shared Vite port 4179 must not cross-contaminate.
- For original V4 comparison, use detached worktrees at the original V4 GitHub commits above and copy the identical `geo-live-performance.test.ts` and `geo-live-performance.spec.ts` fixtures into the respective worktrees. Install the same tokenizer dev dependency for the backend fixture only. The original SDK scale test reports incomplete captures as failures; keep the recorded results. For V2 comparison, copy `geo-execution-v4-loop.test.ts` into exact backend V2 worktree and use `GEO_V2_BASELINE=1`.
- Opt-in actual provider evaluation, no browser dispatch or customer data: set your existing backend AI provider configuration and run `GEO_RUN_LIVE_EVAL=1 npx tsx scripts/evaluate-geo-live.ts`. Add `GEO_LIVE_EVAL_BATCHES=1` to exercise 5/10/20/32 draft actions in a simulated interface with real provider usage and latency. It is a reasoning/authorization simulation, not production browser reliability. Compare on the same model/effort config; both cost and cache hits depend on provider. No real provider calls were made in cloud.
- Raw benchmark rows: [geo-execution-v4-benchmarks.json](geo-execution-v4-benchmarks.json).

## Build and regression status

- Backend optimized full suite: **777 passed, 6 skipped, 0 failed** (92 passing test files, one skipped). All V4 security, no-key mock-provider, delta and 50k-document tests passed. Backend build passed.
- SDK original and optimized builds passed. Optimized targeted reader, adapter, task controller, screen consent, dock, highlight and transition regression suites: **47 passed**. Sequential Chromium scale/native tests: **5 passed**; React/Vue framework tests: **2 passed**. The original full SDK suite had 549 passed and 24 failed under parallel load. The final optimized full SDK suite with two workers had **560 passed, 14 failed** (66 passed / 2 failed test files). The identical two-worker SDK suite on exact V2 had **558 passed, 15 failed** (65 passed / 3 failed test files). Every optimized V4 failing test name also failed in the full V2 run (13 Experiences tests and one GeoCompanionPresentation clarification test); the earlier exact V2 affected-suite run had 57 pass/16 fail and the original V4 affected-suite run had 58 pass/15 fail. Full-suite issues are not represented as a clean bill of health.
- Dashboard build passed; new policy and existing authorization tests: **13 passed**. Full Dashboard: 372 pass/12 fail; the same 12 failures reproduced on the exact V2 baseline in the affected suites. No additional dashboard redesign or optimization changes.
- Optimized SDK GitHub head: 40c356a7868675c4f5772e5eef0cc176b78842e6 (includes observation-only optimization commit 9483492bfeb09ee742a35728dbeba847214280aa). Dashboard V4 GitHub head: 9989290e3468c0ee70bc44f0221566f8ee43f368. Backend optimized implementation commit: 52c63658b9cb65d0d6ced82659c81e6a44617e02; later documentation-only commits record final test results.

**Remaining work:** full general-purpose Playwright-like capability and high-risk confirmation path, complete legacy-planner retirement, live-provider evaluation and provider/model tuning, real customer application end-to-end test with production transport and permissions, profiling cold DOM/layout and global vector retrieval. This development branch should not be deployed solely on the basis of mocked fixture results.
