# Geo Action Intelligence

Phase 4.8.6 starts from the immersive-guidance branches.

| Repository | Verified starting commit |
| --- | --- |
| SDK | `533e176de3a07173c897bc1ab038d69f0c105a1d` |
| Backend | `49018484ce0714c902a266776f2a8b1731ff2427` |
| Dashboard | `89597ce83adcbc6e7facbbf6a33414fcac360f09` |

## Root cause and changes

The previous location detector skipped prompts starting with “wheres.” The previous scorer selected the correct child in the baseline fixture when the child was approved, and selected the parent when that child was missing. The production payload alone did not establish what was present in that revision. Existing published guide tests passed before the change, so the missing guide on the live site was not reproduced as a universal guide failure.

The shared intent resolver normalizes natural requests and handles explicit rejection, recent follow-ups, and approved clarification choices. Location ranking scores the requested label independently from its parent. Labels with small spelling or word-form differences can reach the provider as candidates. An exact, unique approved local control can produce a grounded reply and action without a model call. Duplicate targets prompt for clarification, and prior choices expire and are checked against the current page revision.

Complex decisions use a single JSON generation with the existing provider abstraction. The response contains supported cited lines, intent and an optional proposal. Request-local references such as `I1`, `S1` and `T1` map to approved controls, eligible guides, and supported documented tasks. The backend checks action type, candidate reference and compatible evidence. It preserves independently grounded answer lines when the action is invalid. Ordinary answers without action candidates keep the supported text-streaming path. Structured decisions release validated answer lines once the JSON response arrives and require no separate classification call. The configured OpenAI, Gemini and Vertex adapters share the existing JSON generation interface. Real-provider behavior was not tested.

Server-owned action construction and acceptance use the existing action types, consent, target revision, guide eligibility, task lifecycle and expiration checks. The final answer no longer needs to contain the target label to authorize a highlight. Dynamic guidance still requires visitor acceptance and current screen access. The registered control must also pass the SDK’s existing live DOM checks. The admin preview and private turn diagnostics expose the decision, candidate count, approved candidate label or evidence reference, and applicable reason. The public stream keeps its existing action format.

## Evaluation

The location suite contains 300 labeled cases across five fictional applications, including 275 held-out cases, plus 40 conversation follow-ups. The labels and utterances are synthetic. The provider-contract suite uses mocks.

| Held-out location metric | Immersive baseline | Action Intelligence |
| --- | ---: | ---: |
| Location intent identified | 80/275 | 275/275 |
| Correct target or abstention | 170/275 | 275/275 |
| Correct issued actions / issued actions | 35/50 | 125/125 |
| Correct issued actions / supported requests | 35/125 | 125/125 |
| Parent substitutions | 15 | 0 |
| Excluded or disabled child offered | 0 | 0 |

The 40 follow-up fixtures cover recent and expired references, cancellation, rejecting guidance, switching targets, established-task phrasing and requests to execute. Additional tests cover clarification against a changed revision, invalid or fabricated action references, unsupported claims, invalid citations and provider failures. Existing backend integration tests cover consent, publication, visitor identity and adaptive continuation.

Local interface processing on the 275 labeled fixtures, 8,250 samples per revision, measured 0.013/0.035 ms baseline p50/p95 and 0.027/0.191 ms updated. The separate answer benchmark uses an isolated SQLite database and a mock provider.

| Local answer path | Baseline p50 / p95 ms | Updated p50 / p95 ms | Updated generation calls / retrieval rounds |
| --- | ---: | ---: | ---: |
| Direct live state | 0.129 / 0.480 | 0.307 / 0.790 | 0 / 0 |
| Ordinary knowledge answer | 1.757 / 3.941 | 1.714 / 2.431 | 1 / 1 |
| Verified route | 0.125 / 0.297 | 0.128 / 0.518 | 0 / 0 |
| Incomplete route using a document | 1.960 / 32.515 | 1.819 / 2.453 | 0 / 1 |

These timings exclude real provider and customer network latency. Synthetic results do not estimate production accuracy. Actual provider input-token overhead, model latency, and guide or task recall on customer data remain unmeasured.

## SDK delivery

Rebuilt SDK assets were compared against the verified starting commit. There are no shipped SDK changes, new application dependencies or database migrations.

| Bundle | Raw bytes | Gzip bytes | Change |
| --- | ---: | ---: | ---: |
| Core CDN | 48,192 | 15,095 | 0 |
| Interface reader | 20,722 | 7,837 | 0 |
| Geo Agent | 56,906 | 17,424 | 0 |
| Experiences | 98,718 | 27,704 | 0 |
| Interface scanner | 34,242 | 12,088 | 0 |
| Theme Studio preview | 125,033 | 37,203 | 0 |

## Local verification

1. From the backend checkout, run `npm run build` and `npm test`. For the local comparison, run `node --import tsx scripts/benchmark-geo-action-intelligence.ts /path/to/immersive-backend` and `NODE_ENV=test node --import tsx scripts/benchmark-geo-reasoning.mjs /path/to/immersive-backend`.
2. With all three sibling repositories present, run `npm test` and `npm run build` in the SDK and Dashboard. In the SDK run `npx playwright test --config playwright.integration.config.ts interface-intelligence`. Run integration groups separately when the fixture server reaches its rate limit.
3. Approve **Assign variant** under **Smart onboarding** on the test page. Publish Geo, enable visitor screen access, and ask “Wheres Assign variant inside Smart onboarding?” Confirm the final stream contains `highlight_element`, then accept **Show me where** and check that the highlighted element belongs to Smart onboarding.
4. Open **Agent → Overview → Live preview → Test context → Visitor** and use the fixture URL to inspect the **Action decision** section. Preview shows eligibility and performs no application interaction.

Production deployment and live-provider verification were outside this implementation.
