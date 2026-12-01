# Geo Agent Phase 4.5 foundation and operating guide

Phase 4.5 makes published documentation, approved workflow metadata, and authorized walkthrough state independently usable when Geo answers a visitor. The dashboard preview reports which evidence and services contributed to the response. The browser SDK gains opt-in privacy primitives for future interface work and a complete set of survey delivery assets.

## Starting points

The starting branch was `dev/theme-studio-live-editor-simplification` in each repository. Phase 4.5 is delivered on `dev/geo-agent-phase-4-5-foundation`.

| Repository | Verified starting commit |
| --- | --- |
| SDK | `4ffb311eacae6a6708f806c1e62cc25b1c3f2aa6` |
| Backend | `cbe5c1e36f99209ab0165ea876b6238d99db3565` |
| Dashboard | `194e87124aa63ce71154dfb2d84b0fd4bf10cc90` |

The existing [knowledge engine](knowledge-engine.md), [Geo Agent](geo-agent.md), [skill registry](geo-agent-skills.md), and [walkthrough API](geo-agent-guidance.md) document publishing, indexing, visitor access, and session operations.

## What the audit found

| Finding at the starting commit | Effect | Phase 4.5 change |
| --- | --- | --- |
| Geo called its answer provider only when document retrieval found a match | A good skill or verified in-progress guide could fall through to the configured generic response or provide only its canned text | Any relevant approved evidence can support the answer. Direct walkthrough status uses a local response. |
| Recent turns stored public text and a recommendation, with clarification parsed from display text | The chat recognized a short exact name but lost ordering, expiration, revision bindings, and retry state | Store an ordered, bounded clarification in the existing private turn diagnostics. |
| Common English actions received explicit ranking support and a few product synonyms were global | Unfamiliar verbs, misspellings, and conflicting action clauses often abstained or reached clarification incorrectly | Infer task vocabulary from approved names and intent examples and resolve explicit clause corrections before ranking. |
| Document and skill retrieval embedded compatible requests separately | Matching vectors could cost two calls and twice the query embedding tokens | Coalesce an identical in-flight request inside the turn. |
| A syntactically valid citation was enough to stream a claim | A hallucinated operation could cite a real document | Validate both the request-local evidence identifier and the approved text before streaming. |
| Survey IIFEs and new ESM chunks were absent from the tracked SDK distribution | Serving the tracked snapshot directly could miss lazy assets or deliver older code | Commit the complete output of the existing SDK build as one package snapshot. |
| Seven sidebar tests queried the older `Geo Agent` name | False regressions obscured actual navigation and permission coverage | Use the existing visible `Agent` label while preserving the navigation assertions. |

The knowledge audit followed extraction and chunking through active source revisions, scope filters, keyword ranking, vector compatibility, fusion, and citations. Retrieval filters out hidden or unselected sources and old revisions before considering their chunks. Title and heading hits receive greater lexical weight than body hits. Semantic retrieval checks the configured embedding key and ranks by cosine similarity. A failure can therefore occur because the source is not indexed and enabled, the request lacks overlapping terms with the current chunks, the semantic index is unavailable, or generation fails to quote a supported answer. The supplied symptoms do not identify a failing production source or document. Thresholds and ingestion settings were retained.

## Reasoning and authorization

```mermaid
flowchart TD
  A["Resolve the turn"] --> B["Retrieve approved evidence"]
  B --> C["Generate or answer locally"]
  C --> D["Validate each claim"]
  D --> E["Authorize guidance and persist"]
```

The internal versioned union in `src/lib/geoAgent/evidence.ts` has three evidence types. IDs are scoped to the request.

| Kind | Attribution | Authority |
| --- | --- | --- |
| Documentation | `K1` and subsequent IDs | Selected source, current indexed revision, published visibility rules. Carries the existing document citation. |
| Skill | `S1` | Approved description and intent examples from an eligible published guide revision. The description supports factual text. Intent examples help interpretation. |
| Walkthrough | `W1` | Server-resolved active session in the current conversation, verified guide revision, current step, total steps, lifecycle status, and a short plain-text instruction when available. |

The model sees excerpts with temporary IDs and receives conversation history for interpretation. Stored skill identifiers, revisions, selectors, executable recipes, and arbitrary navigation URLs are outside its response contract. The engine verifies each attributed line against a full approved sentence or complete excerpt, with narrowly normalized articles, whitespace, and plural endings. It rejects unknown IDs, unsupported claims with a valid ID, unmatched conditions, and clipped final document sentences. Standalone document citations remain supported. The public citation list contains only document citations actually used. Skill-backed lines wait for an eligibility recheck before being emitted.

An exact status or continuation question can be answered from the authorized walkthrough with zero retrieval and model calls. A qualifying skill can supply its approved description if generation fails or produces no supported lines. Mixed requests send all relevant available evidence to the existing answer provider. Turns without evidence use focused clarification or the configured fallback. Public document-only provider exceptions retain the existing retryable streaming error. Admin preview reports a bounded reason code, counts, token usage, and timings. Diagnostic fields and choice references are internal to administration and persistence.

The existing Phase 4 transaction authorizes each **Guide me** action against the current widget, visitor and audience, selected skill revision, and approved entry page. Visitors still choose whether to accept and navigate. The active lifecycle, claims, recovery, and observed completion use the existing API. A walkthrough completing records navigation through a guide. Product-task success needs separate product instrumentation.

## Conversation lifecycle and ranking

Each turn uses at most four prior completed turns from the authorized conversation. Private operational state in `geo_agent_turns.skill_diagnostics` records a bounded goal, response type, selected skill revision, and up to three ordered clarification options. Pending choices expire after 15 minutes and obey existing conversation retention. A choice can be a number, ordinal, unique first word, full name, or a supported natural-language selection. The selected ID and revision must still exist in the widget's approved selection and pass current eligibility. An unavailable choice prompts for the task again. A repeated clarification receives one different prompt while the options are live. Another unresolved reply closes that choice. Older conversations with legacy clarification text can still resolve exact, unambiguous names.

Explicit corrections and new questions replace the old goal. Short references can recover a previously approved task, and unresolved pronouns receive a focused question. Typing a cancellation clears the conversational selection. An active walkthrough uses its existing **Cancel walkthrough** control. Conversation reset deletes the saved turns. The SDK calls the existing revocation route on identity reset. Revocation clears private turn diagnostics, cancels in-flight turns and guide sessions, and blocks subsequent transcript reads and messages from the revoked verified conversation.

Skill retrieval combines approved title and examples, description and keyword overlap, limited typo matching, and compatible cosine similarity. Explicit task terms constrain the shortlist when candidate descriptions overlap. A correction such as “I don't want to delete the invoice. I want to download it” uses the affirmative clause and its referent. Multiple plausible actions ask for a choice or abstain. Informational and unsupported requests abstain from guidance. Eligibility and relevance are evaluated independently. Prepared administrator examples remain the best way to teach Geo a customer's terminology. There is no additional intent-ranking provider or OpenAI Decisions API integration.

When document and skill searches need the same exact resolved query and use compatible stored vectors, the request shares one promise owned by the configured embedder. Its key encodes the model, dimensions, and configuration version. Each consumer keeps its deadline. The combined retrieval ends shared work when neither consumer needs it. Keyword retrieval continues on embedding failure. Query vectors and raw provider outputs are not added to persistent storage.

## SDK privacy contract

`src/dom/StrictSemantics.ts` is a pure, opt-in module. It reuses role computation from `ElementLabeler` and the existing marker checks from `SensitiveElementDetector`. The analytics labeler, Guided Capture selector generator, existing theme extractor, and the host runtime keep their existing behavior. The helper is absent from the runtime entry graphs.

- A caller supplies pre-reviewed static labels and route paths. Treat these sets as administrator configuration. Never derive the approved set from a visitor's DOM or data.
- Examine the actual element and its composed and light-DOM ancestors before reading a label. Omit private subtrees, hidden or inert nodes, editable and sensitive inputs, frames, customer-table cells and Movcues-owned surfaces.
- Respect `data-private`, `data-ignore`, `data-analytics-ignore`, `data-movcues-private`, and `data-movcues-no-capture` on the element or an ancestor.
- Resolve a simple associated label or a bounded same-tree `aria-labelledby` reference only when the target is visible, public, and a safe leaf. Reject the complete reference list if one target fails. Aggregate descendant text, field values, placeholders, title, alt, `aria-describedby`, custom labels, selector contents, and arbitrary attribute data are omitted.
- Return known roles, optional approved labels, known containers, and Boolean states. Route normalization strips query strings and fragments and returns only reviewed static paths. Selector helpers accept only reviewed static values for the explicit selector attribute allowlist. The semantic DTO contains no selectors.

This phase adds no DOM scan, observer, runtime extraction, interface storage, screenshots, autonomous actions, package dependency, or database migration. Phase 4.6 can extend the internal evidence union once explicit page and visitor permissions, customer-scoped approved inputs, and revocation are implemented. The strict helpers are ready for controlled fixture work. Live capture still needs those permissions and separate browser privacy review.

## Survey distribution and size

The SDK uses one Vite build for readable and minified IIFEs, the `v1.js` alias, and lazy ESM chunks. Older Git snapshots include built distribution files, and the package exports the survey files by path. No deployment definition in the SDK repository proves that the CDN always builds from source. Publishing a complete synchronized Git distribution therefore protects direct serving from a checkout and npm packaging. Deployers should serve its sibling assets from the same release directory. The test package's `npm pack --dry-run` includes the four survey IIFEs and all ESM chunks. Actual CDN deployment and npm publication were outside this phase.

Byte counts use gzip with timestamp zero. The baseline is a clean rebuild of the verified source, which differs from the stale bundled files in Git.

| SDK artifact | Baseline raw / gzip | Phase 4.5 raw / gzip |
| --- | ---: | ---: |
| Core readable | 82,561 / 20,382 | 82,561 / 20,382 |
| Core minified and `v1.js` | 47,301 / 14,805 | 47,301 / 14,805 |
| Experiences readable | 152,364 / 32,190 | 152,364 / 32,190 |
| Experiences minified | 92,061 / 25,345 | 92,061 / 25,345 |
| Geo Agent readable | 54,495 / 13,536 | 54,469 / 13,531 |
| Geo Agent minified | 36,474 / 11,434 | 36,451 / 11,430 |
| Editor readable | 859,648 / 185,208 | 859,648 / 185,208 |
| Editor minified | 554,300 / 149,457 | 554,300 / 149,457 |
| Survey runtime readable | 32,680 / 7,515 | 32,680 / 7,515 |
| Survey runtime minified | 22,554 / 6,245 | 22,554 / 6,245 |
| Survey editor readable | 46,685 / 9,930 | 46,685 / 9,930 |
| Survey editor minified | 30,566 / 8,430 | 30,566 / 8,430 |
| ESM entry | 134 / 138 | 134 / 138 |
| ESM main chunk | 229,422 / 52,793 | 229,422 / 52,792 |
| ESM editor chunk | 491,326 / 107,911 | 491,326 / 107,911 |
| ESM Geo chunk | 48,783 / 12,570 | 48,757 / 12,563 |
| ESM survey runtime chunk | 29,824 / 7,059 | 29,824 / 7,059 |
| ESM survey editor chunk | 19,451 / 4,957 | 19,451 / 4,957 |
| ESM survey editing chunk | 206,304 / 48,126 | 206,304 / 48,126 |

Readable and minified bundles serve distinct delivery modes. ESM splits survey features with dynamic imports. The theme preview embeds a smaller standalone runtime for a separate sandbox. Existing duplication between alternative delivery modes was retained. Checklist delivery remains within the experiences runtime.

## Verification

| Suite | Starting results | Phase 4.5 |
| --- | --- | --- |
| Backend `npm test` | 610 passed, 5 skipped | 616 passed, 5 skipped |
| Dashboard `npm test` | 343 passed, 7 sidebar failures | 350 passed |
| SDK `npm test` | 473 passed | 503 passed |
| SDK survey browser scenarios | 15 existing checks passed across Chromium, Firefox and WebKit | 21 across the three engines, including versioned readable and `v1.js` paths |
| Local Geo and guidance browser integration | Starting commit was not timed browser-by-browser | 12 scenarios across Chromium, Firefox and WebKit |
| Browser runtime compatibility | Reproduced the same Guide preview restart assertion failure in all three engines | 84 other checks passed, and the corrected restart check passed in all three engines |
| Strict privacy | New suite | 30 cases, zero fixture leaks |

Builds and type checks succeeded across the three repositories. SDK browser coverage includes IIFE and ESM lazy survey delivery, script retry and deduplication, structured and legacy authoring, branching, persistence, and sandboxed preview. Local Geo browser integration covers public chat, consent, cross-page guide launch, recovery, missing targets, cancellation, and the guide lifecycle. Backend authorization fixtures cover stale revisions, forged or copied actions, scope and identity, widget and guide revocation, withdrawn versions, and audience changes. No test accepted an unauthorized guidance recommendation or launch.

Chromium also passed the Flow Builder, checklist authoring and delivery, and inert Geo preview in Theme Studio workflows. The old Guide preview restart test now verifies consent before returning to the configured start page. Two older Chromium end-to-end tests still fail at the same selectors on the starting and Phase 4.5 commits. `theme-studio.spec.ts` expects a heading called **Themes**, and `survey-workflow.spec.ts` expects the old **On-site Visual Builder** choice in the survey creation dialog. The structured and legacy survey bundle suites and the current Geo Theme Studio smoke test pass. Run the heavier builder suites separately to avoid hitting the shared loopback fixture's rate limit.

The labeled deterministic evaluation is in `tests/geo-foundation-evaluation.test.ts`. Running its 116 retrieval fixtures against both ranking revisions measured the following results.

| Metric | Starting ranking | Phase 4.5 ranking |
| --- | ---: | ---: |
| Top-1 on 85 unambiguous supported requests | 65 / 85 | 85 / 85 |
| Top-3 recall on those requests | 82 / 85 | 85 / 85 |
| Correct abstention on unsupported requests | 27 / 27 | 27 / 27 |
| False recommendations on unsupported requests | 0 / 27 | 0 / 27 |
| Correct clarification on labeled ambiguity | 1 / 4 | 4 / 4 |

The 37 labeled multi-turn cases include 15 choice selections, 12 context resolutions, and 10 cancellation, expiry, or repeat handling cases. All passed. The API fixture checks that a repeated question changes the prompt and that an ordinal still resolves after that prompt. It also verifies a stale stored choice cannot select a newer revision. Separate evidence fixtures cover document, skill, walkthrough, and combined answers along with provider failures and keyword fallback. Invented references and unsupported claims with valid references were dropped in the adversarial cases. These finite fixtures are regression measures. They do not estimate accuracy over customer traffic.

A combined evidence preview with synthetic token accounting returned one generation call, 50 input tokens, 15 output tokens and one four-token embedding request. The starting implementation had two independent embedding call sites for that same indexed query, each consuming the four mock tokens. The combined preview completed in approximately 8 ms to the first delta and 8 ms total in one local run. The local document-only browser fixture recorded 2–4 ms to first delta and 60 synthetic model tokens. A verified direct walkthrough status performed zero generation and embedding calls. The test doubles, local storage, and loopback timings cannot establish live model quality, pricing, or network latency. There were no paid provider calls.

## Running it locally

Check out `dev/geo-agent-phase-4-5-foundation` in sibling `Loopz`, `Loopz-Backend`, and `Loopz-Frontend` directories. Install dependencies with `npm ci` in each repository. Use the existing backend and dashboard environment configuration. Tests use isolated fixtures and require no API key.

- Backend suites run with `npm run build` and `npm test`. For a short check, use `npx vitest run tests/geo-foundation-evaluation.test.ts tests/geo-agent.test.ts tests/geo-guidance.test.ts`.
- Dashboard suites run with `npm run build` and `npm test`. Use the repository's configured API URL for the build.
- SDK suites run with `npm run build` and `npm test -- --minWorkers=2 --maxWorkers=2`.
- For survey browser checks, install Playwright's Chromium, Firefox, and WebKit and run `MOVCUES_SDK_PREVIEW_DIR="$PWD/dist" npx playwright test tests/browser/survey-bundles.spec.ts` in the SDK.
- For the local API and dashboard browser checks, run `GEO_AGENT_INTEGRATION=true KNOWLEDGE_WORKER_ENABLED=true npx playwright test --config playwright.integration.config.ts tests/integration/geo-agent.spec.ts tests/integration/geo-guidance.spec.ts` after the SDK build completes.

In the dashboard, open **AI Adoption → Agent → Skills** and use the existing preview. Verify that the expected published guide is selected, the visitor is eligible, and the source is indexed if documentation is expected. Expand **Retrieval diagnostics** to inspect evidence and call counts. Useful answers are limited by the completeness of approved sources and short query context. Broad paraphrasing, long-term conversation memory, customer-specific vocabulary without approved examples, live model output, and live CDN and Railway behavior still require separate validation.
