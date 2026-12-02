# Geo Agent dynamic guidance and product navigation

## Starting point

| Repository | Verified remote head of dev/geo-agent-intelligent-interface |
| --- | --- |
| SDK | `656b0896f2eeaffdc2df6951da4321407c3d95dc` |
| Backend | `49965e2ee236e676bcf624d9e8fbad7997879e02` |
| Dashboard | `ca993755cb548b36b656bdf81f44b323e6edffdf` |

The SDK and dashboard heads preserve the Geo chat and preview refinements. The two short SHAs in the implementation brief did not resolve in the fetched repositories. Work started from the confirmed branch heads.

Phase 4.7 stored reviewed control identities, selectors and destinations and could explain approved interface facts. Prerecorded guides already supported their own authorization and page continuation. Dynamic guidance adds a single-control action to the existing chat protocol. Product planning derives a navigation graph from the existing interface registry. [Jimo’s Interface and Page details documentation](https://help.usejimo.com/docs/experiences/agent/knowledge/interface/page-details) was the functional reference for contextual help and page curation.

## Dynamic highlighting

A completed answer can include a `highlight_element` action with an opaque UUID, **Show me where** label, and expiration. The action is constructed by the API from the uniquely relevant approved control or the first link in a verified plan. The model cannot mint or populate it. Eligible guide-backed workflow recommendations retain priority for multi-step task requests. Simple location questions can use dynamic guidance.

`POST /public/sites/:siteId/geo-agent/:experienceId/conversations/:conversationId/highlight` validates the signed visitor, conversation owner, published version, configured page targeting, screen consent, page, revision, approved control and expiration. A signed visitor supplies current customer identity proof. The opaque UUID is keyed to the turn, visitor, widget version, page, revision and target. The response contains only the accepted target descriptor and a short lease. It is never included in model context.

The existing lazy interface module resolves allowlisted selectors, checks the element’s approved role, label, parent and container, and falls back to a bounded unique semantic match when locators are absent. Navigation targets must additionally match the approved static same-origin href. Hidden, private, ambiguous, disabled and detached targets fail closed. The outline uses existing geometry and theme primitives. Acceptance can scroll an off-screen target into view. Escape and **Dismiss highlight** clear it. The overlay is non-intercepting. Route changes, identity changes, consent withdrawal, guide activation and widget teardown cancel it. It can stay visible for up to 20 seconds and is revalidated every five seconds during that interval. Local privacy and target checks also run while it is visible.

## Product navigation

The server reads a bounded snapshot of at most 250 enabled approved interface pages. It applies workspace, site, origin, verified audience and widget page restrictions before constructing the graph. Nodes contain approved revisions. Edges are readable, unambiguous links to exact registered same-origin static routes. Existing scanned destinations and administrator-confirmed links share the same registry. A removed relationship is withdrawn from the active snapshot on save. Re-approval updates the revision. Destination access is checked again when a first-step highlight is accepted.

The planner ranks approved names, descriptions and relevant controls, with limited context from the recent conversation goal. It finds a shortest verified path with breadth-first search and a six-hop limit. Among equally short options it visits reliable selectors first. Ambiguous destinations prompt clarification. A disconnected known destination can be named without invented directions. Parameterized destinations cannot be reached by substituting or exposing a sample record identifier. The host application still enforces its own permissions.

Plans are rendered deterministically as text using approved page and control names. They carry no URLs, raw locators or operational commands. The visitor navigates manually. Existing prerecorded guide continuation remains separate from these single-action plans.

## Configure and test

1. Open **Agent → Knowledge → Interface** and register the pages involved.
2. Scan and approve the controls. Under the source page’s **Details → Navigation relationships**, confirm or remove the destination of each navigation link. Destinations must be registered and approved before they can participate in a plan.
3. For highlighting, allow visitor screen opt-in on the current source page and approve the revision.
4. Publish the Geo widget. From the registered source page, ask for a feature on an approved destination page. To highlight the first link, enable screen access and select **Show me where**.
5. The existing dashboard Geo preview shows the selected control or rejection reason, approved plan steps, or a missing path. It does not execute an action.

Use sibling checkouts on `dev/geo-agent-dynamic-guidance`. Build the SDK before running the combined Playwright scenario.

```sh
# In Loopz-Backend and the SDK
npm run build
# In Loopz-Frontend
npm run build --workspace=@movcues/dashboard
# In Loopz
GEO_AGENT_INTEGRATION=true KNOWLEDGE_WORKER_ENABLED=true npx playwright test --config playwright.integration.config.ts interface-intelligence.spec.ts
npm pack --dry-run
```

No dependencies, migrations or new AI calls are needed for deterministic navigation or highlighting. Automated tests can use the existing local provider fixture.

## Bundle measurements

Raw bytes / gzip bytes from the verified starting head and rebuilt SDK.

| Asset | Before | After |
| --- | ---: | ---: |
| Core | 48,192 / 15,072 | 48,192 / 15,072 |
| Experiences | 92,224 / 25,365 | 92,224 / 25,365 |
| Geo Agent | 44,632 / 13,845 | 47,740 / 14,542 |
| Interface reader | 10,000 / 3,818 | 12,542 / 4,803 |
| Administrative scanner | 34,242 / 12,000 | 34,242 / 12,000 |
| Visual editor | 554,300 / 149,954 | 554,300 / 149,954 |

The highlight uses the lazy interface reader. Geo can also load that reader when it needs a consented snapshot. Each explicit highlight needs one acceptance request and up to three additional authorization requests if it remains visible for the entire lease.

## Navigation benchmark

Synthetic four-branch graphs with up to four eligible links per page. Medians across 51 in-process runs, excluding database and network time.

| Pages | Graph construction | Rank and plan | Route length |
| --- | ---: | ---: | ---: |
| 10 | 0.034 ms | 0.032 ms | 2 |
| 50 | 0.158 ms | 0.116 ms | 3 |
| 100 | 0.223 ms | 0.166 ms | 4 |
| 250 | 0.400 ms | 0.261 ms | 4 |

The navigation evaluation covers shortest paths, cycles, missing edges, unregistered parameterized routes, alternate locator quality and ambiguous destinations. Browser tests use synthetic application pages, a local backend and an isolated provider. Authorization is verified in the local environment. Production deployment and real customer route coverage are separate from these checks.
