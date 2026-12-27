# Geo Execute V2 verification

The V2 feature flag remains off by default. These evaluations use an isolated fixture
database and no production visitor data.

## Repeatable local tests

Run from Loopz-Backend:

```sh
npm test -- tests/agent-skills.test.ts tests/geo-execution-policy.test.ts tests/geo-execution-v2-evaluation.test.ts --silent=false --reporter=verbose
```

The scale fixture persists 2,056 synthetic knowledge documents (including retired,
excluded and private evidence) and 2,053 approved controls across 18 pages. It
compares lexical with deterministic synthetic-vector retrieval, and V1-compatible
flag-off with V2 flag-on control selection. Synthetic vector results are not
provider-quality benchmarks. It does not validate thousands of distinct pages:
the existing navigation graph has a 250-page limit.

The cross-page API case uses an actual published Geo widget and approved pages,
no Skill, site screen consent, real operation claims and simulated verified browser
outcomes. The scripted model is counted before and after progression.

## Opt-in live provider evaluation

Configure a temporary OpenAI key in the process environment (never in a committed
file). Set `GEO_V2_LIVE_EVAL=true` and optionally `OPENAI_MODEL` (default:
`gpt-5-mini`). Run:

```sh
npm test -- tests/geo-execution-v2-evaluation.test.ts --silent=false --reporter=verbose
```

The opt-in test uses the actual OpenAI provider, four synthetic questions, and
identical flag-off/flag-on contexts. It reports model calls, input/output tokens,
embedding calls, and first-action/total latency. It does not generate live
embeddings or perform browser interactions. This is a paid provider evaluation:
never set the opt-in flag in routine CI. No API request was made during the cloud
verification because an unauthenticated connectivity probe to api.openai.com
timed out. Live model accuracy remains unmeasured.

## Chromium

Run the existing SDK integration scenarios from Loopz with
`GEO_EXECUTION_ENABLED=true` and `GEO_EXECUTION_V2_ENABLED=true`:

```sh
npx playwright test --config=playwright.integration.config.ts --project=chromium tests/integration/geo-execution-v2.spec.ts tests/integration/geo-execution-cross-page.spec.ts
```

Use a working Chromium executable and the three sibling repositories. The
cloud's Chromium wrapper pointed to a missing binary; no browser test ran.
The API simulation must not be mistaken for actual browser verification.

## Cloud results

- Backend focused expanded regression: 130 passed, plus 3 new deterministic
  cases; the opt-in live test was skipped.
- Cross-page API progression: 3 operations, 77 ms server/test-harness progression
  time in one run, 3 scripted planning turns, 0 subsequent model calls.
- Synthetic document retrieval: 6/10 top-1 and top-5 lexical (7.73 ms median),
  10/10 top-1 and top-5 synthetic hybrid (13.91 ms median). Hybrid made 10 mock
  embedding calls; lexical made none. These are not V1 versus V2 improvements:
  both versions reuse the hybrid retrieval engine.
- Control retrieval: V1-compatible 10.46 ms median, V2 14.82 ms median over six
  alternating samples. Both modes found the expected top-ranked control.
- Full SDK suite: 546 passed / 23 failed. Focused reruns on exact V1 and V2
  source trees each had 59 passed / 14 failed with identical failed test names.
- Full Dashboard suite: 355 passed / 15 failed. Focused reruns on exact V1
  and V2 source trees had 82 passed / 12 failed and 83 passed / 11 failed,
  respectively; every reproducible V2 failure also occurred in V1.
- No production or SDK bundle changes in this verification commit.
