# Geo Agent Interface Knowledge and live screen access

Phases 4.6 and 4.7 extend the Phase 4.5 evidence pipeline with reviewed product controls and a visitor’s permitted current interface state. Administrators configure pages in the dashboard, scan them from the existing Live Editor dock, and approve the draft before Geo uses it. Visitors can separately grant screen access for the page they are on.

## Starting commits and audit

| Repository | Verified base on `dev/geo-agent-phase-4-5-foundation` |
| --- | --- |
| SDK | `392ba7da7fba93c50585e8d92764af42d2cc1a93` |
| Backend | `e64134faba1c30808dc29fe33af65576d9aadc34` |
| Dashboard | `ee47b736143e97ed9c659c1c629aba6cbdc1db2d` |

The dashboard base includes the focused Agent and Experiences navigation. The route helper originally recognized only exact Geo page URLs. Existing Knowledge Sources loaded inside Geo Agent and used the current workspace and site. The supported nested route now opens Agent navigation and marks Knowledge active. The unused old Experiences hover menu broke the dashboard build at the starting commit. Its removal preserves the focused navigation already shipped. An older integration assertion for the former hover menu was updated to check the current links.

The existing Guide Capture and SDK analytics have distinct purposes. The Phase 4.5 strict semantic utilities provide an appropriate capture boundary here. The existing Live Editor dock, SDK single-use launch pattern, tenant middleware, visitor sessions, guide authorization, retrieval, and model providers are reused. Scanner sessions authorize only interface drafts, with a separate origin-bound token exchange.

Jimo’s dashboard provides a functional reference for placing the interface registry inside Agent Knowledge and giving each page its own curation and policy. Movcues uses its existing dashboard components and structural thumbnails. [Jimo Interface](https://help.usejimo.com/docs/experiences/agent/knowledge/interface) · [Jimo Page details](https://help.usejimo.com/docs/experiences/agent/knowledge/interface/page-details)

## Configure a page

| Dashboard location | Purpose |
| --- | --- |
| Agent → Knowledge → Sources (`/knowledge`) | Existing document and source management |
| Agent → Knowledge → Interface (`/knowledge/interface`) | Search, register, open, and rescan pages |
| `/knowledge/interface/:pageId` | Review controls, associate existing skills, and edit page policy |

1. Choose a tagged page to prefill its name, application URL, and approved route. The picker uses a valid exact tag path or a matching path recorded by the SDK. You can edit these fields or enter them manually. The scan URL must be a safe same-origin sample such as `/projects/example`, and the route can be a pattern such as `/projects/:projectId`. The registry rejects overlapping rules and launch URLs with query strings or fragments.
2. Prepare a rescan and open **Edit on site**. **Scan** progressively discovers controls and suggests names from declared metadata, accessible names, associated labels and bounded static text. The dock shows candidate names, suggested descriptions and reviewed locator options. **Interact** collects newly visible controls as you open menus and dialogs. Previously observed controls stay in the local review panel when they collapse.
3. In **Review**, check which labels and descriptions are safe to share. You can select named controls in bulk and uncheck individual items. Ambiguous and unnamed candidates are ineligible for bulk inclusion. **Finish** posts only explicitly selected metadata. A rescan retains IDs when identity is unambiguous, preserves existing descriptions against generated defaults, and reports ambiguous matches and entries beyond the catalog limit.
4. Back in Knowledge, reload the page and review the grouped draft. Use the filters and selection controls to allow or exclude groups. The UI shows observed parent and region metadata. Advanced selectors accept only reviewed exact `data-testid`, `data-qa` and `data-movcues-target` attributes. The optional description suggestions still operate on small batches of reviewed metadata.
5. **Save draft** persists the curation. **Approve revision** makes it available to Geo. The existing approved snapshot remains active during a rescan. Changing readability to excluded, disabling live access, tightening the audience, archiving, and disabling take effect on save. The page can be restored from archive or removed.

The **Skills** tab associates existing guide-backed skills as registry metadata. Widget selection, visitor eligibility, publication checks, and explicit navigation consent still govern whether an interaction can start. Pages show a rescan suggestion after 30 days by default. The period is editable, and age alone does not change permissions.

For local development, set the connected site's domain to the full loopback origin (for example, `http://127.0.0.1:8080`). Set `INTERFACE_DEV_ORIGIN` to that same origin in the backend's local `.env` and restart the API. This also allows static `.html` and `.htm` routes on that origin. Remove the setting and restart to disable local registration and scanning. Production ignores the setting.

## Consent and evidence

| Stage | Authority and behavior |
| --- | --- |
| Curated answer | The server matches the authorized product route against the active interface revision and retrieves matching approved metadata. No live SDK read is needed. |
| Availability | The existing Geo session or conversation response reports an eligible route pattern and revision. Drafts, unregistered pages, disabled widgets, and restricted audiences fail closed. |
| Visitor opt-in | The visitor presses the eye button and approves the explanation. The grant lives in memory in the widget and in the scoped conversation on the server for up to 20 minutes. |
| On-demand read | One ticket is issued for the exact request ID. The SDK lazy-loads the reader and resolves approved controls locally. The ticket expires after 15 seconds and supports one consumption. |
| Withdrawal | Switching the eye off, changing route or identity, resetting chat, or destroying the widget clears cached consent and aborts pending capture. The server also rejects stale grants, wrong revisions, and replay. |
| Response | Geo may use current Boolean observations alongside document, skill, walkthrough, or approved interface evidence. Simple state answers are deterministic and cost no model or embedding calls. |

**Scan and curate** reads only the controls in the approved catalog. **Read live** can also observe explicitly developer-registered structural roles marked `data-movcues-readable="true"` after privacy checks. A pre-reviewed label is still required for any named control. A registered dialog can support a generic observation that a dialog appears open; its contents are outside this contract.

The two evidence kinds use request-local identifiers `I` for approved metadata and `L` for observed state. Browser observations are untrusted. The server checks the page, active revision, consent, ticket, expiry, supported role states and approved IDs again, then renders bounded facts. A catalog entry supports where a control usually is or what its approved description says. Current visibility or state requires a matching observation. Geo cannot infer why a button is disabled or whether a purchase, write, or payment succeeded from the DOM. Document citations and guide authorization retain their existing contracts.

## Data and privacy

Migration `0047_interface_knowledge` adds `interface_pages`, `interface_scan_sessions`, and consent metadata on `geo_agent_conversations`. Each page owns its current approved and draft definitions in Turso, with a version check and atomic revision activation. Site and organization scopes stay explicit. Enablement and revision checks apply on every live ticket and message. No separate vector store or per-element/live snapshot embeddings are used.

Only approved labels and role-specific Boolean states are read. Checkboxes and switches may be recognized as controls. Their selection and checked values are excluded. Native text field values, passwords, OTPs, payment values, hidden DOM, contenteditable content, customer data cells, referenced private labels, and third-party frames are excluded. Approved custom dropdown options may be read while visible. A native browser popup and closed shadow trees remain outside capture. Accessibility labels on private or hidden descendants do not bypass the exclusions. Slotted elements must pass both light and composed ancestor checks.

Supported exclusion attributes are `data-private`, `data-ignore`, `data-analytics-ignore`, `data-movcues-private`, and `data-movcues-no-capture`. Movcues-owned surfaces are excluded. Static labels are checked before transmission and validated again on the server. Developers and administrators should use the markers for any custom surface that can contain customer records and curate labels as static product copy.

Live messages carry only an approved path pattern, version, timestamp, single-use ticket, opaque request-specific references to approved elements, and permitted Boolean states or structural roles. Screen permission and live message requests use a fixed route representative for the existing authorization channel. Query strings, fragments, customer identifiers, screenshots, selectors, names from the DOM, and form values are outside the snapshot. The existing ordinary Geo and analytics transports retain their independent URL handling. The backend keeps only consent metadata, approved registry content, and the resulting chat answer. Raw snapshots are transient and are never sent to embeddings, logged, or stored in conversations.

## API and operating notes

| API | Effect |
| --- | --- |
| Admin `/orgs/:orgId/sites/:siteId/knowledge/interface/pages` | Lists or registers pages |
| Admin `/orgs/:orgId/sites/:siteId/knowledge/interface/tagged-pages` | Lists the site's tagged pages and their valid sample URLs |
| Admin `…/pages/:pageId` | Loads, edits, archives, disables, or deletes a page |
| Admin `…/pages/:pageId/{approve,scan,enrich}` | Approves a draft, creates a one-time editor launch, or requests bounded suggestions |
| On-site `/public/interface-editor/{exchange,draft}` | Trades the origin-bound token for short-lived draft access and saves reviewed metadata |
| Visitor `…/conversations/:conversationId/screen-access` | Grants or withdraws an authorized screen permission |
| Visitor `…/conversations/:conversationId/screen-access/ticket` | Issues a single-turn ticket and the current page read policy |

The administrator’s Geo preview shows approved interface fact counts for eligible simulated URLs. Live observations are exercised in the visitor widget. The scanner transmits a reviewed local selection. The reader looks at one approved page, can walk up to 1,400 nodes within a nominal 70 ms traversal budget, and sends at most 32 observations with a 6,000-byte server limit. It uses no mutation observer, polling loop, website actions, screenshots, or browser AI. The ordinary SDK does not load either interface bundle during regular visits.

Role matching and curation are deliberately conservative. Very large or slow DOM trees can exceed the traversal budget and fall back to curated, skill, or document evidence. Highly specific widget page rules may reject the normalized route representative and keep live access unavailable. A customer app that supplies no clean representative scan page may need to register safe interface metadata manually. Editing a registered route requires registering a new page.

## Verification and performance

| Suite | Starting result | Combined phases |
| --- | --- | --- |
| Backend tests | 616 passed, 5 skipped | 619 passed, 5 skipped |
| Dashboard tests | 349 passed, 1 stale navigation test failed | 352 passed |
| SDK tests | 503 passed | 507 passed |
| Browser interface workflow | New coverage | Scanner, revision, consent, answers, withdrawals and route changes across three engines |
| Existing Geo and guidance browser integration | Older chat test targeted the previous sidebar | 12 passed across Chromium, Firefox, and WebKit after updating the navigation locator |
| Survey distribution integration | 21 checks inherited from Phase 4.5 | 21 passed across the three engines |

A cross-browser integration scenario uses the real SDK, dashboard, local libSQL and HTTP backend with an isolated model test double. It covers nested navigation and refresh, draft approval and screen opt-in, explicit on-site selection, snapshot privacy, model-free state answers, revocation, and changing routes. Other fixtures cover cross-tenant access, forged IDs, malicious or private page data, unauthorized stores, replay, and expiry.

The final local fixture produced a 286-byte JSON snapshot containing one approved control. Capture took 2–9 ms, and submission to the rendered answer took 83–113 ms. The first approved read requested one lazy ESM reader chunk. Each observed turn used one application-level ticket request plus the existing answer request. The browser took zero live snapshots while screen access was disabled and made zero answer-provider or embedding calls for the simple state question. Mixed evidence may add up to four matched controls to the existing answer prompt. Live model token overhead and customer network latency were not profiled.

The package dry run included all 177 package files and every declared export. The older Theme Studio and legacy survey authoring selectors documented in the Phase 4.5 report were outside the targeted browser rerun for these phases.

Bundle sizes are raw bytes and gzip bytes. Readable and minified variants are separate delivery targets. The SDK’s two new modules are lazy. The admin scanner reuses the dock and shared semantic extraction. Only the reader is needed for visitor observations.

| Asset | Phase 4.5 raw / gzip | Phase 4.6–4.7 raw / gzip |
| --- | ---: | ---: |
| `sdk.js` | 82,561 / 20,382 | 84,081 / 20,743 |
| `sdk.min.js` | 47,301 / 14,805 | 48,192 / 15,076 |
| `sdk-experiences.js` | 152,364 / 32,190 | 152,620 / 32,229 |
| `sdk-experiences.min.js` | 92,061 / 25,345 | 92,224 / 25,372 |
| `sdk-geo-agent.js` | 54,469 / 13,531 | 65,841 / 16,285 |
| `sdk-geo-agent.min.js` | 36,451 / 11,430 | 43,460 / 13,425 |
| `sdk-editor.js` | 859,648 / 185,208 | 859,648 / 185,208 |
| `sdk-editor.min.js` | 554,300 / 149,457 | 554,300 / 149,457 |
| `sdk-interface.js` | — | 13,305 / 4,106 |
| `sdk-interface.min.js` | — | 7,352 / 2,987 |
| `sdk-interface-scan.js` | — | 32,818 / 9,932 |
| `sdk-interface-scan.min.js` | — | 22,571 / 8,227 |
| `sdk-surveys.min.js` | 22,554 / 6,245 | 22,554 / 6,245 |
| `sdk-survey-editor.min.js` | 30,566 / 8,430 | 30,566 / 8,430 |
| `sdk-theme-preview.min.js` | 90,878 / 26,537 | 96,812 / 28,230 |
| `sdk.esm.js` | 134 / 138 | 134 / 138 |
| ESM reader chunk | — | 11,617 / 3,737 |
| ESM scanner chunk | — | 6,944 / 2,602 |
| ESM shared dock | — | 16,061 / 5,238 |
| ESM widget | 48,757 / 12,563 | 56,607 / 14,334 |

No package dependency was added. Unit and browser tests used local synthetic product data. There were no paid AI provider calls. Existing live provider behavior, CDN publication, and Railway deployment were outside the verification environment.

## Local validation

Check out `dev/geo-agent-intelligent-interface` in sibling SDK, backend, and dashboard directories. Run `npm ci` and the build and test scripts in each. Apply the backend migration to an isolated database using `npm run db:migrate` before testing with a persistent local database. The test backend fixture applies migrations automatically.

After building the SDK, run:

```sh
GEO_AGENT_INTEGRATION=true KNOWLEDGE_WORKER_ENABLED=true npx playwright test \
  --config playwright.integration.config.ts tests/integration/interface-intelligence.spec.ts
MOVCUES_SDK_PREVIEW_DIR="$PWD/dist" npx playwright test tests/browser/survey-bundles.spec.ts
npm pack --dry-run
```

The three repositories use the same phase branch. Delivery stays on that branch.

## Intelligent scanner and semantic reading

The scan starts with a bounded local walk and yields between slices. It handles up to 12,000 visited nodes and 160 catalog candidates per scan session. **Interact** runs a throttled observer on the host document only during that mode. Review is local until you explicitly select and save controls. If a safe, verifiable name or unique target is unavailable, a row needs additional curation. Shadow roots open to page code can be walked, with locators omitted when document-level resolution is unavailable. Closed shadow roots, frames, private regions and native select option contents are excluded. Menus that open and close between scan slices can require another interaction.

The registry stores optional parent labels, coarse scan regions and declared destinations in the existing revision JSON. Positional capture distinguishes stored placement from current viewport intersection. A destination requires a same-origin anchor with a matching static `data-movcues-interface-route` attribute. Geo verifies that the destination is registered, enabled and eligible for both the current visitor and published widget before including related facts. No page is fetched or traversed through a navigation link. Missing, ambiguous or ineligible targets provide no related evidence.

Live screen access still uses the conversation's opt-in, current route, approved revision and single-use ticket. The reader tries explicit locators before bounded DOM traversal. An incomplete observation carries `complete: false` and reports only independently resolved catalog controls and safe structural signals. Missing observations are not interpreted as absence. Read live additionally permits generic landmark observations within developer-marked `data-movcues-readable="true"` scopes. Dynamic labels and values remain outside that policy. Provider evidence includes only bounded approved excerpts and structured facts. Locators, raw routes and DOM content stay out of provider evidence.

These phases use existing registry storage, scanner authorization, SDK loader and optional enrichment endpoints. No dependency or database migration is required. Deterministic scan suggestions and simple observed-state responses use zero model calls.

### Phase 4.7.1–4.7.4 verification

The starting coordinated heads were SDK `4463fea` (including the shared dock), backend `a81e0a7`, and dashboard `2dcfe10`. The three repositories continue on `dev/geo-agent-intelligent-interface`. Builds and type checks passed in the SDK, backend and dashboard. The combined browser test passed in Chromium, Firefox and WebKit. It verified nested text, icon-only labels, associated form labels, retention of a closed menu option, the exact reviewed draft payload, and a consented partial snapshot on a 10,000-node visitor page. All 33 Guided Capture and dock regression tests passed across those engines. Provider behavior was tested with an isolated local provider. No paid model calls were made.

| Synthetic Chromium fixture | Previous reader | Updated reader |
| --- | --- | --- |
| 50 ordinary nodes | 0.2 ms, 1 observation | 0.2 ms, 1 observation |
| 1,000 ordinary nodes | 1.1 ms, 1 observation | 1.2 ms, 1 observation |
| 5,000 ordinary nodes | 1.7 ms, no snapshot | 1.8 ms, 1 partial observation |
| 10,000 ordinary nodes | 2.6 ms, no snapshot | 2.0 ms, 1 partial observation |

Timings are medians across nine local reads of one approved target. The isolated partial result took 164 bytes and the ticketed integration payload took 325 bytes. These figures measure synthetic reader capture. They do not estimate full-product naming coverage or production latency.

| Minified asset | Starting gzip bytes | Updated gzip bytes |
| --- | ---: | ---: |
| Core | 15,072 | 15,072 |
| Experiences | 25,365 | 25,365 |
| Geo Agent | 13,443 | 13,443 |
| Interface reader | 2,989 | 3,818 |
| Administrative scanner | 9,562 | 12,000 |
| Visual editor | 149,954 | 149,954 |

The reader remained under the 6 KB gzip target. The scanner's additional code covers bounded discovery, local review, relationships and locator validation. The SDK package dry run contained 181 entries.
