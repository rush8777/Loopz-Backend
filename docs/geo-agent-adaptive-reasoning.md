# Geo Agent adaptive reasoning and task continuity

## Starting revisions

All three starting heads were fetched from `dev/geo-agent-dynamic-guidance`. Each was titled **light fixes**.

| Repository | Starting revision |
| --- | --- |
| SDK | `4091c416d045acddc8df6f1f0c37e60a1ff6c432` |
| Backend | `14e60ae94776f84cd86f11474e8061f1db37ca38` |
| Dashboard | `9bef50ba57669bf4e81f20abcca64b623563f024` |

## How Geo reasons

The answer pipeline keeps the deterministic answer for a permitted current screen state and a sufficiently supported verified route. Incomplete and ambiguous routes now allow configured knowledge retrieval before navigation fallback. Explicit requests for help performing a task also give documented procedures a chance to supplement route evidence. Existing eligible prerecorded skills retain priority for supported workflows.

Standard retrieval shares the current per-turn query embedding across knowledge and approved skills. It requests up to six chunks. Where relevant evidence is thin, one distinct lexical round can contribute up to three deduplicated, goal-matching chunks. The extra round has a 500 ms local wait budget and makes zero extra embedding calls. The answer path uses at most one generation call. The configurable `GEO_AGENT_REASONING_MS` budget defaults to 8,000 ms for retrieval and answer generation. This timer does not measure browser latency or hosting network time. If it expires, existing grounded content or an available interface fallback can still be returned.

The planner reads existing chunks from configured, public, active source revisions. A clear numbered procedure can be delivered without a model. Conflicting numbered procedures do not produce a task offer. Simple ordered website lists now retain numbering during ingestion. A PDF can support a task when its extracted text preserves numbered steps in the indexed chunk. Prose and older website chunks remain available to ordinary grounded answers. Re-sync an older website source to index its ordered list structure.

## Task lifecycle

An explicit request such as **Help me manage subscription settings** can return **Guide me through this**. The accepted task stores a goal, revision, expiry, and referenced graph edges or a knowledge chunk in the same authorized conversation. One active task is allowed per conversation. New offers replace unaccepted offers. Active tasks expire 20 minutes after the offer. Replayed confirmations cannot advance the same revision twice.

An authorized `POST /public/sites/:siteId/geo-agent/:experienceId/conversations/:conversationId/task` handles acceptance, arrival, continuation, pause, resume and cancellation. The SDK uses one task request per event and coalesces duplicate route events. Normal chat history restoration can still make its existing request after a reload. The SDK stores the resume pointer and existing visitor credential in session storage for active tasks, including widgets with page-scoped chat history. The task restores when an eligible widget is opened after a reload or full page navigation. Continuation requires an eligible widget on the destination. No idle task requests or screen reads are added.

Each step revalidates the published widget, visitor, current page and source or interface revisions. Registered destinations can advance only after arrival on the expected authorized page. A click by itself does not mark progress. For a documented step without a verifiable transition, **Continue** records visitor confirmation. Reaching the requested page or confirming the documented steps describes guidance progress. It does not verify a business operation.

A mismatched route or changed interface revision can trigger bounded graph replanning toward the same destination, with no new model call. A single documented step can hand off to a verified path when one becomes available. Otherwise Geo pauses with the goal still retained. If a source is removed, private or superseded, its old steps are withheld. Tasks on an unregistered page can display approved text and require visitor confirmation.

Visual guidance reuses the existing highlight action and reader. Per-page screen consent is still required and stays off after navigation until the visitor enables it. Task-scoped highlights also revalidate the current step and expiry. No browser-side planner, persistent observer, autonomous navigation or application interaction is introduced.

## Local setup

1. Check out the coordinated branch in all three repositories and apply backend migration `0048_geo_agent_adaptive_task` with the existing migration runner.
2. Add a public knowledge source with a clear, numbered procedure and select it in the Geo widget's configuration. Publish the widget. Register and approve any page controls you want to offer for highlighting.
3. On a page where the widget is available, ask for help with the documented goal, accept **Guide me through this**, then follow the instructions. Grant screen access on each eligible page when you want to use **Show me where**.
4. Preview diagnostics displays the reasoning path, retrieval rounds, provider calls, first grounded response timing and available task source.

Run `npm run build` and the repository's existing unit commands. From the SDK repository, run the isolated browser workflow with `GEO_AGENT_INTEGRATION=true KNOWLEDGE_WORKER_ENABLED=true npx playwright test --config playwright.integration.config.ts adaptive-geo.spec.ts`.

## Measured behavior

Warm local orchestration measurements over 50 iterations per version and scenario after 10 warm-up runs. The ordinary document test uses a mock model and local libSQL. Measurements include local retrieval calls where applicable. They exclude HTTP, customer network latency, and the production provider. Query counts below are reasoning-level SQL selects, excluding public route authorization and turn persistence.

| Scenario | Baseline p50 / p95 | Updated p50 / p95 | Updated SQL selects | Updated model calls |
| --- | ---: | ---: | ---: | ---: |
| Current interface state | 0.079 / 0.136 ms | 0.100 / 0.266 ms | 0 | 0 |
| Ordinary knowledge answer | 1.018 / 1.485 ms | 1.491 / 2.843 ms | 1 | 1 mock |
| Verified route | 0.127 / 0.226 ms | 0.135 / 0.248 ms | 0 | 0 |
| Incomplete route | 0.050 / 0.247 ms | 1.450 / 5.631 ms | 1 | 0 |

The incomplete-route baseline returned a navigation fallback without checking knowledge. The updated fixture returned three published documentation steps. The test paths used no paid calls. Task progression and graph replanning are model-free. Production latency and live customer route coverage were not measured.

| Minified asset | Starting raw / gzip bytes | Updated raw / gzip bytes |
| --- | ---: | ---: |
| Core SDK | 48,192 / 15,072 | 48,192 / 15,072 |
| Experiences | 92,224 / 25,365 | 92,307 / 25,388 |
| Geo Agent | 48,681 / 14,851 | 52,759 / 15,823 |
| Interface reader | 12,542 / 4,803 | 12,542 / 4,803 |
| Administrative scanner | 34,242 / 12,000 | 34,242 / 12,000 |
| Visual Editor | 554,300 / 149,954 | 554,300 / 149,954 |

Experiences adds the task-aware route teardown check. The existing lazy Geo module holds the visitor controls and resume pointer. No dependency was added.

To reproduce the local benchmark, check out backend commit `14e60ae` in a separate worktree with its dependencies available, then run `NODE_ENV=test node --import tsx scripts/benchmark-geo-reasoning.mjs ../baseline-backend` from the updated backend.
