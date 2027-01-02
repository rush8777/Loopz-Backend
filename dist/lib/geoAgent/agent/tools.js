import { exploration, discoveredOperation, loadExecutionPolicy, policyOperation, policyReference, policyCurrent, deniedByPolicy, policyAllowsRule } from "../executionPolicy.js";
import { explicitNumericValue } from "../task.js";
import { currentExecutionSkill, operationFor } from "../../skills/execution.js";
import { groundedFor, objectiveKey, verifiedReveal } from "../../interfaceKnowledge/trusted.js";
import { z } from "zod";
import { shortestPaths } from "../../interfaceKnowledge/navigation.js";
import { currentPublicChunk, currentKnowledgeMatches, knowledgeRevisionKey } from "../../knowledge/retrieval.js";
import { entryDecision, resolveGuidanceGuide } from "../guidance.js";
import { canHighlight } from "../highlight.js";
import { activeDocumentSteps, documentedSteps, graphPlan } from "../task.js";
import { requestEmbeddings } from "../queryEmbeddings.js";
import { retrieveGeoKnowledge, withinSignal } from "../adaptiveRetrieval.js";
import { workflowPlanningContext } from "../../skills/contracts.js";
import { retrieveSkills, skillStillEligible } from "../../skills/retrieval.js";
import { elementRank, evidenceDescription, interfaceSemanticSearch, interfaceTerms, lexicalInterfaceRank, strongInterfaceMatch } from "../../interfaceKnowledge/semantics.js";
import { clipEvidence, plainEvidence } from "../evidence.js";
import { agentRef as ref, References } from "./grounding.js";
const resultSchema = z.record(z.string(), z.json());
const empty = z.object({}).strict();
const query = z.string().trim().min(1).max(180);
const offset = z.number().int().min(0).max(480).default(0);
const limit = z.number().int().min(1).max(8).default(5);
const pageInput = z.object({ page: ref.optional(), offset, limit }).strict();
const errors = (error) => ({ error });
const excerpt = (text, size = 480) => plainEvidence(text).slice(0, size);
export function agentTools(options, signal) {
    const { access, db, scope, config, page, screen } = options;
    let policy;
    let policyPromise;
    let knowledgeMs = 0;
    const getPolicy = () => policyPromise ??= loadExecutionPolicy(db, scope.orgId, scope.siteId).then(value => policy = value);
    const evidence = new References();
    const pages = new References();
    const elements = new References();
    const documents = new References();
    const skills = new References();
    const plans = new References();
    const dependencies = new References();
    const routes = new References();
    const proposals = new References();
    const tools = new Map();
    const embeds = requestEmbeddings(options.embedder, signal);
    const searchSemantics = interfaceSemanticSearch(db, embeds.embedder);
    const pendingClarification = options.history.at(-1)?.clarification ? options.history.at(-1) : undefined;
    const initialQuery = pendingClarification ? [pendingClarification.question.slice(0, 105), pendingClarification.message.slice(0, 45), options.question.slice(0, 28)].join(" ") : options.question;
    const initialTerms = interfaceTerms(initialQuery);
    const trace = [];
    const knowledge = new Map();
    const actionEvidence = new Map();
    const cache = new Map();
    let skillMetrics;
    let graphPromise;
    const graph = () => graphPromise ??= options.navigation?.();
    const pageRef = (item) => pages.add(item.id + "/" + item.revision, item);
    const pickPage = (reference) => reference ? pages.get(reference) : page;
    const currentPage = (item) => item.id === page?.id && item.revision === page.revision;
    const entityMatch = (query, label) => {
        const normalize = (text) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
        const entity = normalize(label);
        return entity.length >= 3 && (" " + normalize(query) + " ").includes(" " + entity + " ") ? 10 : 0;
    };
    const pageData = (item) => ({ ref: pageRef(item), name: item.name, route: item.route });
    const sameObservation = () => !!screen?.consent && !!screen.observedAt && Date.now() - screen.observedAt <= 30_000;
    const liveAllowed = () => screen && sameObservation() ? screen.current() : Promise.resolve(false);
    const observed = (target) => currentPage(target.page) && sameObservation()
        ? screen?.observation?.elements.find(item => item.id === target.element.id) : undefined;
    const eligibleHighlight = (target) => target.page.definition.liveEnabled && canHighlight(target.element) &&
        target.page.definition.elements.filter(other => other.readable && other.label === target.element.label
            && other.role === target.element.role && other.parentLabel === target.element.parentLabel && other.container === target.element.container
            && (!target.element.selectors.length || other.selectors.some(selector => target.element.selectors.includes(selector)))).length === 1;
    const verifiedDestination = (target, navigation) => target.element.destination
        ? navigation?.explicitEdges.get(target.page.id)?.find(edge => edge.control.id === target.element.id &&
            edge.to.route === target.element.destination)?.to : undefined;
    const ground = (target) => {
        const proof = target.page.grounding?.[target.element.id];
        return groundedFor(proof, options.groundingObjective ?? options.question, target.element.label, target.element.role);
    };
    let revisionCheck;
    const currentGround = async (target) => {
        const proof = ground(target);
        return !!proof && await liveAllowed() && (!options.trustedContext || await (revisionCheck ??= knowledgeRevisionKey(db, { ...scope, sourceIds: config.sourceIds }).then(key => key === options.trustedContext.revisionKey))) && await currentPublicChunk(db, { ...scope, sourceIds: config.sourceIds }, proof.chunk);
    };
    const mayOfferHighlight = () => !!screen?.available && access.canStart && !access.hasActiveGuidance;
    const controlData = (target, navigation, live = false, initial = false) => {
        const { page, element } = target;
        const key = pageRef(page) + "/" + element.id;
        const destination = verifiedDestination(target, navigation);
        const label = element.label;
        const discovered = page.discoveredIds?.has(element.id) === true;
        const approvedDescription = element.semantic?.evidence.kind === "destination" && !destination ? "" : evidenceDescription(element);
        const documented = discovered ? ground(target) : undefined;
        const description = documented?.instruction ?? (initial ? excerpt(approvedDescription, 160) : approvedDescription);
        const text = [discovered ? `${label} is a temporarily observed ${element.role} on ${page.name}.` : `${label} is an approved ${element.role} on ${page.name}.`,
            element.parentLabel && `It is under ${element.parentLabel}.`, element.region && `Its approved position is ${element.region}.`,
            destination && `${label} opens ${destination.name}.`, description].filter(Boolean).join(" ");
        const observation = live ? observed(target) : undefined;
        const liveText = observation && [`${label} is visible on the current screen.`,
            observation.position && `${label} is in the ${observation.position} position.`,
            observation.enabled !== undefined && `${label} is ${observation.enabled ? "enabled" : "disabled"}.`,
            observation.expanded !== undefined && `${label} is ${observation.expanded ? "open" : "closed"}.`,
            observation.required === true && `${label} is required.`,
            observation.selected !== undefined && `${label} is ${observation.selected ? "selected" : "unselected"}.`].filter(Boolean).join(" ");
        const reference = elements.add(key, target);
        const proof = evidence.add(key + (initial ? "/summary" : "/approved"), { text, ...(discovered && { live: true, current: liveAllowed }) });
        const highlightable = (!discovered || !!documented || element.selectors.length > 0 && !page.definition.ordinaryDiscovery) && mayOfferHighlight() && currentPage(page) && eligibleHighlight(target) &&
            (!element.destination || !!destination) && observation?.enabled !== false;
        if (currentPage(page))
            actionEvidence.set(proof, { type: "start_task", target: reference });
        const knowledgeEvidence = documented && evidence.add(key + "/knowledge", { text: documented.instruction, current: () => currentGround(target) });
        if (knowledgeEvidence)
            actionEvidence.set(knowledgeEvidence, { type: "start_task", target: reference });
        const nextCandidates = documented?.reveals.filter(item => !page.definition.elements.some(control => control.label === item.label && control.role === item.role)).slice(0, 4)
            .map(item => ({ label: item.label, role: item.role, ref: dependencies.add(key + "/next/" + item.action + "/" + item.label + "/" + item.role, { parent: target, ...item }) }));
        const operation = discovered
            ? live && currentPage(page) ? discoveredOperation(policy, scope.siteId, page, page.definition, element, documented) : undefined
            : element.selectors.length || observation?.enabled === true ? policyOperation(policy, scope.siteId, page, element) : undefined;
        const permittedOperation = operation?.operation === "click" && element.role === "button" && observation?.expanded !== false ? undefined : operation;
        const details = { ref: reference, evidence: proof, label, role: element.role,
            ...(permittedOperation && { execution: { operation: permittedOperation.operation, valuePolicy: permittedOperation.valuePolicy, inputName: permittedOperation.inputName, choices: permittedOperation.valuePolicy === "visitor_choice" ? permittedOperation.allowedValues : undefined } }),
            description, parent: element.parentLabel, region: element.region, highlightable, ...(discovered && { source: "temporary_live", ...(knowledgeEvidence && { knowledgeEvidence, operation: documented.operation, entity: documented.entity, terminology: documented.kind, ...(nextCandidates?.length && { nextCandidates }) }) }) };
        return { ...details, ...(initial ? {} : { page: pageData(page) }),
            destination: destination ? { verified: true, ...pageData(destination) } : element.role === "link" ? { verified: false,
                ...(permittedOperation?.operation === "navigate" && { explore: true }) } : undefined,
            ...(observation && liveText && { live: { observed: true, position: observation.position, enabled: observation.enabled,
                    expanded: observation.expanded, required: observation.required, selected: observation.selected,
                    evidence: evidence.add(key + "/observed", { text: liveText, live: true, current: liveAllowed }) } }),
        };
    };
    function register(name, description, schema, permission, effect, handler) {
        const parameters = z.toJSONSchema(schema, { io: "input" });
        delete parameters.$schema;
        tools.set(name, {
            definition: { name, description, parameters }, permission, effect, timeout: 4_500, resultLimit: 3_800,
            async run(input, work) {
                const parsed = schema.safeParse(input);
                if (!parsed.success)
                    return errors("invalid_arguments");
                return handler(parsed.data, work);
            },
        });
    }
    register("get_screen_context", "Read approved current page and available live screen observations. Static controls do not imply current visibility.", empty, "interface", "read", async () => {
        if (!page)
            return { available: false, limitation: "No approved page or live observation is available." };
        const live = await liveAllowed();
        const observedIds = new Set(live ? screen?.observation?.elements.map(item => item.id) : []);
        const controls = page.definition.elements.filter(element => element.readable && observedIds.has(element.id)).slice(0, 5);
        const structure = live ? screen?.observation?.structure : undefined;
        const structureEvidence = structure?.length ? evidence.add("observed/structure", {
            text: structure.map(item => item === "dialog" ? "A dialog is open on the current screen." : `A ${item} is visible on the current screen.`).join(" "),
            live: true, current: liveAllowed,
        }) : undefined;
        return { available: true, page: { ...pageData(page), revision: page.revision }, screenAccessAvailable: screen?.available ?? false, consent: screen?.consent ?? false,
            headings: page.definition.elements.filter(element => element.readable && element.role === "heading").slice(0, 5).map(element => element.label),
            activeGuidance: access.hasActiveGuidance ?? false,
            ...(live ? { observedAt: screen?.observedAt, controls: controls.map(element => controlData({ page, element }, undefined, true)), structure, structureEvidence,
                limitation: "Snapshot of permitted visible controls at capture time. Results may be incomplete." }
                : { limitation: "No fresh permitted live observation. Page data is approved static content." }) };
    });
    register("get_page_content", "Read approved page description, headings and readable content. Omit page to use the current page.", pageInput, "interface", "read", async (input) => {
        const selected = pickPage(input.page);
        if (!selected)
            return errors("page_unavailable");
        const approved = selected.definition.elements.filter(item => item.readable && item.category === "Content");
        const summary = `${selected.name}. ${selected.definition.description}`;
        return { page: pageData(selected), description: selected.definition.description,
            evidence: evidence.add(pageRef(selected) + "/content", { text: summary }),
            items: approved.slice(input.offset, input.offset + input.limit).map(element => controlData({ page: selected, element }, undefined)),
            nextOffset: input.offset + input.limit < approved.length ? input.offset + input.limit : null };
    });
    register("search_interface", "Search approved pages and controls by purpose, label, section or verified destination.", z.object({
        query, page: ref.optional(), role: z.string().max(32).optional(), kind: z.enum(["page", "element"]).optional(), limit,
    }).strict(), "interface", "read", async (input, work) => {
        const navigation = await graph();
        const selected = input.page ? pickPage(input.page) : undefined;
        if (input.page && !selected)
            return errors("page_unavailable");
        const available = selected ? [selected] : navigation?.approvedPages ?? (page ? [page] : []);
        const terms = interfaceTerms(input.query);
        const matches = input.kind === "element" || input.role ? [] :
            available.map(item => ({
                score: lexicalInterfaceRank(terms, item.name) * 3 + lexicalInterfaceRank(terms, item.route + " " + item.definition.description),
                data: () => ({ kind: "page", page: pageData(item), description: item.definition.description,
                    evidence: evidence.add(pageRef(item) + "/content", { text: `${item.name}. ${item.definition.description}` }) }),
            }));
        if (input.kind !== "page") {
            const controls = available.flatMap(item => item.definition.elements
                .filter(element => element.readable && (!input.role || input.role === element.role))
                .map(element => ({ page: item, pageId: item.id, element, lexical: elementRank(terms, element, [item.name, verifiedDestination({ page: item, element }, navigation)?.name].filter(Boolean).join(" ")) })));
            controls.sort((a, b) => b.lexical - a.lexical);
            const semantic = controls.some(({ element }) => strongInterfaceMatch(terms, element)) ? undefined
                : await searchSemantics(input.query, controls, work);
            matches.push(...controls.map(target => ({
                score: target.lexical + (semantic?.get(target.element) ?? 0) + (policy?.policy.enabled ? entityMatch(input.query, target.element.label) + (currentPage(target.page) ? 0.5 : 0) : 0),
                data: () => ({ kind: "element", ...controlData(target, navigation) }),
            })));
        }
        return { items: matches.filter(item => item.score > 0).sort((a, b) => b.score - a.score)
                .slice(0, input.limit).map(item => ({ ...item.data(), score: item.score })) };
    });
    register("list_highlightable_elements", "List approved highlightable controls on an eligible page. Live state is available only with fresh consent.", pageInput, "interface", "read", async (input) => {
        const selected = pickPage(input.page);
        if (!selected)
            return errors("page_unavailable");
        const navigation = await graph();
        const live = currentPage(selected) && await liveAllowed();
        const targets = selected.definition.elements.map(element => ({ page: selected, element })).filter(target => eligibleHighlight(target)
            && (!target.element.destination || !!verifiedDestination(target, navigation)));
        return { items: targets.slice(input.offset, input.offset + input.limit).map(target => controlData(target, navigation, live)),
            nextOffset: input.offset + input.limit < targets.length ? input.offset + input.limit : null, screenAccess: live };
    });
    register("inspect_element", "Inspect an approved control and its verified destination and permitted live state, using a returned element reference.", z.object({ element: ref }).strict(), "interface", "read", async (input) => {
        const target = elements.get(input.element);
        if (!target)
            return errors("invalid_reference");
        return { item: controlData(target, await graph(), currentPage(target.page) && await liveAllowed()) };
    });
    register("search_knowledge", "Search the configured public product knowledge. Reformulate the query or try another tool if results are insufficient.", z.object({ query, limit }).strict(), "public", "read", async (input, work) => {
        const cached = options.trustedContext;
        const reuse = cached && cached.expiresAt > Date.now() && cached.objective === objectiveKey(options.groundingObjective ?? options.question) &&
            input.query === options.question.trim().slice(0, 180) && cached.sources === JSON.stringify(config.sourceIds.slice().sort()) &&
            cached.pageId === page?.id && cached.revision === page.revision && cached.revisionKey === await knowledgeRevisionKey(db, { ...scope, sourceIds: config.sourceIds });
        const current = reuse ? await currentKnowledgeMatches(db, { ...scope, sourceIds: config.sourceIds }, cached.chunks) : undefined;
        const reused = current && current.length === cached.chunks.length && input.limit <= 6;
        const matches = reused ? current.slice(0, input.limit)
            : (await retrieveGeoKnowledge(db, embeds.embedder, { ...scope, publicOnly: true, question: input.query, sourceIds: config.sourceIds, topK: input.limit, signal: work,
                localTrace: options.localTrace }, false, () => { })).matches;
        options.localTrace?.record("knowledge_cache", { query: options.localTrace.fingerprint(input.query), hit: !!reused });
        work.throwIfAborted();
        return { items: matches.map(item => {
                knowledge.set(item.chunkId, item);
                const citation = { documentId: item.documentId, title: item.title, url: item.url };
                const reference = documents.add(item.chunkId, item);
                const content = plainEvidence(item.content);
                const text = clipEvidence(content, 580);
                const visibleText = text.replace(/\s+/g, " ");
                const sourceParagraphs = content.split(/\n\s*\n/u).map(paragraph => paragraph.replace(/\s+/g, " ").trim())
                    .filter(paragraph => paragraph && visibleText.includes(paragraph));
                return { ref: reference, title: item.title, section: item.heading, excerpt: text, numberedProcedure: documentedSteps(item.content).length > 1,
                    evidence: evidence.add(reference, { text: `${item.title}. ${text}`, citation, sourceParagraphs,
                        current: () => currentPublicChunk(db, { ...scope, sourceIds: config.sourceIds }, item.chunkId) }) };
            }) };
    });
    function resolveGuide(skill) {
        return resolveGuidanceGuide(db, scope, { skillId: skill.id, skillRevision: skill.versionId }, config.skillIds, access.origin, access.verifiedIdentity);
    }
    async function skillResults(text, start, count, work, list) {
        const skillAccess = { origin: access.origin, verifiedIdentity: access.verifiedIdentity, inspect: access.preview,
            permitted: access.permitted, workflowPage: !list && access.pageUrl ? new URL(access.pageUrl).pathname : undefined };
        const found = await retrieveSkills(db, scope, config.skillIds ?? [], text, skillAccess, embeds.embedder, work, list && !text);
        work.throwIfAborted();
        skillMetrics = found;
        return { items: await Promise.all(found.eligibleActions.slice(start, start + count).map(async (skill) => {
                const ref = skills.add(skill.id + "/" + skill.versionId, skill);
                const { name, description, intentExamples } = skill.metadata;
                if (skill.workflow) {
                    const current = () => skillStillEligible(db, scope, skill, skillAccess);
                    const workflow = skill.workflow;
                    const catalog = workflow.mode === "execute" ? (await graph())?.approvedPages ?? (page ? [page] : []) : [];
                    const reviewedInteractions = workflow.mode === "execute" ? workflow.scope.flatMap(rule => {
                        const targetPage = catalog.find(item => item.route === rule.page);
                        const target = targetPage?.definition.elements.find(element => element.id === rule.targetId);
                        if (!targetPage || !target || !eligibleHighlight({ page: targetPage, element: target }) || !operationFor(workflow, targetPage, target))
                            return [];
                        return [{ element: elements.add(pageRef(targetPage) + "/" + target.id, { page: targetPage, element: target }),
                                label: target.label, page: targetPage.route, operation: rule.operation,
                                ...(rule.valuePolicy?.startsWith("visitor_") ? { requiresVisitorValue: true, valuePolicy: rule.valuePolicy, inputName: rule.inputName } : { approvedValue: rule.allowedValues[0] }) }];
                    }) : [];
                    const executionFact = access.canStart && reviewedInteractions.length ? `${name}: ${reviewedInteractions.map(item => {
                        if (item.operation === "navigate")
                            return `open “${item.label}”`;
                        if (!("approvedValue" in item))
                            return `use an explicit visitor value or ask for “${item.label}”`;
                        if (item.operation === "select")
                            return `select “${item.approvedValue}” in “${item.label}”`;
                        if (item.operation === "type")
                            return `enter “${item.approvedValue}” in “${item.label}”`;
                        return `click “${item.label}”`;
                    }).join(", ")}. These approved steps require screen access and separate execution consent.` : undefined;
                    // A bounded reviewed scope can supply a candidate in administrator-listed order.
                    // The existing planner rejects incompatible routes/revisions; the model must
                    // independently choose whether that candidate matches the visitor objective.
                    const preplanned = workflow.mode === "execute" && reviewedInteractions.length === workflow.scope.length &&
                        reviewedInteractions.length > 0 && reviewedInteractions.length <= 6 && reviewedInteractions[0].page === page?.route &&
                        await execute({ id: "skill-navigation", name: "plan_workflow", arguments: { skill: ref,
                                steps: reviewedInteractions.map(item => ({ element: item.element })) } }, false);
                    return { ref, name, description: excerpt(description, 145), guideAvailable: false, score: skill.score,
                        workflow: { ...workflowPlanningContext(skill.workflow), mode: skill.workflow.mode },
                        ...(reviewedInteractions.length && { reviewedInteractions }),
                        ...(preplanned && "verifiedPlan" in preplanned && typeof preplanned.verifiedPlan === "string" && { verifiedPlan: preplanned.verifiedPlan }),
                        evidence: evidence.add(ref, { text: `${name}. ${description}${executionFact ? ` ${executionFact}` : ""}`,
                            ...(executionFact && { renderedFact: executionFact }), current: executionFact ? async () => await current() && !!await currentExecutionSkill(db, scope, config.skillIds, { id: skill.id, revision: skill.versionId }) : current }),
                        ...(executionFact && { capabilityFact: true }) };
                }
                const proof = evidence.add(ref, { text: `${name}. ${description}`, current: async () => !!await resolveGuide(skill) });
                actionEvidence.set(proof, { type: "start_guide", target: ref });
                return { ref, name, description, intentExamples: intentExamples.slice(0, 2), guideAvailable: true, score: skill.score, evidence: proof };
            })), nextOffset: start + count < found.eligibleCount ? start + count : null };
    }
    register("search_skills", "Search eligible published walkthroughs and natural-language workflows. Workflow instructions are planning hints and require independently verified controls and transitions.", z.object({ query, limit }).strict(), "guidance", "read", (input, work) => skillResults(input.query, 0, input.limit, work, false));
    register("list_guides", "List published guides enabled for Geo and eligible for this visitor. Search is optional.", z.object({ query: query.optional(), offset, limit }).strict(), "guidance", "read", async (input, work) => {
        const result = await skillResults(input.query ?? "", input.offset, input.limit, work, true);
        const items = await Promise.all(result.items.map(async (item) => {
            const guide = await resolveGuide(skills.get(item.ref));
            if (!guide)
                return null;
            const entry = access.pageUrl && entryDecision(guide.definition, new URL(access.pageUrl), guide.skill.entryPath, guide.guide.buildUrl);
            return { ...item, entry: entry ? entry.mode : "unverified", prerequisites: guide.skill.metadata.preconditions };
        }));
        return { ...result, items: items.filter(Boolean) };
    });
    register("get_guide_details", "Read the scope, approved instructions and current entry availability of an eligible guide.", z.object({ guide: ref, offset, limit }).strict(), "guidance", "read", async (input) => {
        const skill = skills.get(input.guide);
        const guide = skill && await resolveGuide(skill);
        if (!guide || !skill)
            return errors("guide_unavailable");
        const entry = access.pageUrl && entryDecision(guide.definition, new URL(access.pageUrl), guide.skill.entryPath, guide.guide.buildUrl);
        const steps = guide.definition.steps.slice(input.offset, input.offset + input.limit).map((step, index) => {
            const number = input.offset + index + 1;
            const title = excerpt(step.label || step.content.heading, 120);
            const instruction = excerpt(step.content.body, 250);
            return { number, title, instruction, evidence: evidence.add(input.guide + "/" + number, {
                    text: `Step ${number}. ${title}. ${instruction}`, current: async () => !!await resolveGuide(skill),
                }) };
        });
        return { name: skill.name, purpose: skill.metadata.description, entry: entry ? entry.mode : "unverified",
            prerequisites: skill.metadata.preconditions, steps, nextOffset: input.offset + input.limit < guide.definition.steps.length ? input.offset + input.limit : null };
    });
    register("get_navigation_links", "List approved links and distinguish links with a verified, eligible destination.", pageInput, "interface", "read", async (input) => {
        const selected = pickPage(input.page);
        if (!selected)
            return errors("page_unavailable");
        const navigation = await graph();
        const links = selected.definition.elements.filter(element => element.readable && element.role === "link");
        return { page: pageData(selected), items: links.slice(input.offset, input.offset + input.limit).map(element => controlData({ page: selected, element }, navigation)),
            nextOffset: input.offset + input.limit < links.length ? input.offset + input.limit : null };
    });
    register("plan_navigation", "Find a verified route to a page or off-page control. Set review:true for a page where the visitor must review information; arrival alone does not complete review. Pass verifiedPlan directly to start_task.", z.object({ destination: ref.optional(), element: ref.optional(), review: z.boolean().optional() }).strict(), "interface", "read", async (input) => {
        if (!!input.destination === !!input.element || input.review && input.element)
            return errors("invalid_arguments");
        const target = input.element ? elements.get(input.element)?.page : pages.get(input.destination);
        const navigation = await graph();
        if (!target || !page || !navigation?.pages.some(item => currentPage(item)))
            return errors("route_unavailable");
        if (currentPage(target)) {
            return { reachable: true, alreadyThere: true, destination: pageData(target),
                evidence: evidence.add("current-page", { text: `The current page is ${target.name}.` }) };
        }
        const steps = shortestPaths(navigation, page.id).get(target.id);
        if (!steps?.length || steps.at(-1)?.to.revision !== target.revision)
            return { reachable: false, limitation: "No verified eligible route." };
        if (input.element) {
            const route = steps.map(({ from, control }) => ({
                element: elements.add(pageRef(from) + "/" + control.id, { page: from, element: control }),
            }));
            return execute({ id: "navigation-workflow", name: "plan_workflow",
                arguments: { steps: [...route, { element: input.element }] } }, false);
        }
        const planned = { schemaVersion: 1, destination: target, steps };
        const reference = routes.add(input.destination, planned);
        const instructions = steps.map(({ from, to, control }) => `From ${from.name}, select “${control.label}” to open ${to.name}.`);
        const proof = evidence.add(reference, { text: instructions.join(" ") });
        const task = input.review ? { kind: "workflow", steps: steps.map(({ from, to, control }, index) => ({
                page: from.id, revision: from.revision, control: control.id, instruction: instructions[index],
                completion: { type: "route", destination: to.id },
            })), review: { page: target.id, revision: target.revision, instruction: "Review the information on this page for your requested objective, then confirm that you have finished." } } : graphPlan(planned);
        const verifiedPlan = access.canStart ? plans.add(reference, { task, evidence: proof,
            instruction: instructions[0], navigation: planned }) : undefined;
        if (verifiedPlan)
            actionEvidence.set(proof, { type: "start_task", target: verifiedPlan });
        return { reachable: true, ref: reference, verifiedPlan, destination: pageData(target), evidence: proof,
            steps: steps.map(({ from, to, control }, i) => ({ from: pageData(from), to: pageData(to),
                control: elements.add(pageRef(from) + "/" + control.id, { page: from, element: control }), instruction: instructions[i] })) };
    });
    register("create_guidance_plan", "Convert a numbered approved documentation procedure into a guidance plan. Navigation tools already return a verified plan.", z.object({ kind: z.enum(["route", "document"]), route: ref.optional(), document: ref.optional() }).strict(), "interface", "prepare", async (input) => {
        if (input.kind === "route" ? !input.route || !!input.document : !input.document || !!input.route)
            return errors("invalid_arguments");
        if (!access.canStart)
            return errors("active_guidance");
        if (input.kind === "route") {
            const navigation = routes.get(input.route);
            if (!navigation)
                return errors("invalid_reference");
            const instructions = navigation.steps.map(({ from, to, control }) => `From ${from.name}, select “${control.label}” to open ${to.name}.`);
            const plan = { task: graphPlan(navigation), evidence: evidence.add(input.route, { text: instructions.join(" ") }), navigation,
                instruction: instructions[0] };
            const reference = plans.add(input.route, plan);
            actionEvidence.set(plan.evidence, { type: "start_task", target: reference });
            return { ref: reference, evidence: plan.evidence, instruction: plan.instruction };
        }
        const item = documents.get(input.document);
        if (!item)
            return errors("invalid_reference");
        const steps = await activeDocumentSteps(db, { ...scope, sourceIds: config.sourceIds }, item.chunkId);
        if (steps.length < 2)
            return errors("procedure_unavailable");
        const citation = { documentId: item.documentId, title: item.title, url: item.url };
        const proof = evidence.add(input.document, { text: `${item.title}. ${steps.map(step => step.text).join(" ")}`, citation,
            current: () => currentPublicChunk(db, { ...scope, sourceIds: config.sourceIds }, item.chunkId) });
        const plan = { task: { kind: "document", chunk: item.chunkId }, evidence: proof, instruction: steps[0].text };
        const reference = plans.add(input.document, plan);
        actionEvidence.set(plan.evidence, { type: "start_task", target: reference });
        return { ref: reference, evidence: plan.evidence, instruction: plan.instruction };
    });
    register("plan_workflow", "Build a bounded workflow from approved control references in order. For a temporary control supply its exact knowledgeEvidence reference as knowledge. Set reveal to a verified dependent control (next step or final completion evidence) named in the approved description or parent relationship. For a specific option or tab, selected:true verifies selection. Use autonomous:true only when the context explicitly permits skill-independent execution and all selected controls have approved execution operations. Otherwise use an Execute Skill reference as skill only when the visitor asks Geo to act and the workflow matches. Set expanded:true for a verified expandable control. For visitor-value policies the runtime reads the original request and asks only for missing values. Never pass a value. For authorized preparation followed by a manual final action set autonomous:true and handoff:true. Exclude that final action and explain the handoff in the offer. For an Execute fixed input step, set confirmValue:true if it is unclear whether the visitor wants the Skill’s approved fixed value or to supply their own manually. For a terminal read-only review use reviewPage (approved page ref) with the last navigation link, even if its destination is not registered; only visitor-controlled arrival can confirm that page. For Guide-only numeric inputs use visitorValue with the exact visitor-supplied number and valueSkill for its approved input control. Never use visitorValue for Execute. Partial steps request fresh observation.", z.object({ steps: z.array(z.object({ element: ref, knowledge: ref.optional(), reveal: ref.optional(), selected: z.boolean().optional(), expanded: z.boolean().optional(), confirmValue: z.boolean().optional(), valueSkill: ref.optional(), visitorValue: z.string().max(20).optional() }).strict()).min(1).max(6), partial: z.boolean().optional(), autonomous: z.boolean().optional(), handoff: z.boolean().optional(), skill: ref.optional(), reviewPage: ref.optional() }).strict(), "interface", "prepare", async (input) => {
        if (!access.canStart || !page)
            return errors("workflow_unavailable");
        const selected = input.steps.map(step => elements.get(step.element));
        if (selected.some(target => !target || !eligibleHighlight(target)) || !currentPage(selected[0].page))
            return errors("invalid_reference");
        const snapshot = await getPolicy();
        const skill = input.skill ? skills.get(input.skill) : undefined;
        if (input.handoff && !input.autonomous)
            return errors("invalid_arguments");
        if (input.autonomous && (!snapshot?.policy.enabled || input.skill || input.partial || options.continuation))
            return errors("execution_unavailable");
        const execution = options.continuation?.execution ??
            (input.autonomous && snapshot ? policyReference(snapshot) : skill?.workflow?.mode === "execute" ? { id: skill.id, revision: skill.versionId } : undefined);
        const workflow = execution && await currentExecutionSkill(db, scope, config.skillIds, execution);
        if (input.skill && (!workflow || options.continuation))
            return errors("execution_unavailable");
        if (execution?.policy && new Set(selected.map(target => target.page.id + "\0" + target.element.id)).size !== selected.length) {
            return errors("repeated_execution_control");
        }
        const reviewPage = input.reviewPage && pages.get(input.reviewPage);
        if (input.reviewPage && (!reviewPage || execution || !reviewPage.definition.liveEnabled || input.partial))
            return errors("invalid_review_page");
        const navigation = selected.some(target => target?.element.destination) ? await graph() : undefined;
        const steps = [];
        for (let i = 0; i < selected.length; i++) {
            const target = selected[i];
            const next = selected[i + 1];
            const temporary = target.page.discoveredIds?.has(target.element.id);
            const knowledge = temporary ? ground(target) : undefined;
            if (temporary && (!await currentGround(target) || input.steps[i].knowledge !== controlData(target, navigation).knowledgeEvidence))
                return errors("invalid_reference");
            const destination = verifiedDestination(target, navigation);
            // Infer only the same approved dependency that an explicit reveal would validate.
            // Do not require a redundant model argument for a verified adjacent transition.
            const relationship = (dependent) => temporary || dependent.page.discoveredIds?.has(dependent.element.id)
                ? verifiedReveal(knowledge, ground(dependent), dependent.element.role)
                : dependent.element.parentLabel === target.element.label || evidenceDescription(target.element).toLowerCase().includes(dependent.element.label.toLowerCase());
            const inferred = !input.steps[i].selected && next && next.page.id === target.page.id &&
                next.page.revision === target.page.revision && next.element.id !== target.element.id &&
                ["button", "menuitem", "tab", "combobox", "link", "option"].includes(target.element.role) &&
                relationship(next);
            const reveal = input.steps[i].reveal ?? (inferred ? input.steps[i + 1].element : undefined);
            const rule = execution?.policy ? temporary
                ? discoveredOperation(snapshot, scope.siteId, target.page, target.page.definition, target.element, knowledge)
                : policyOperation(snapshot, scope.siteId, target.page, target.element)
                : workflow && !temporary && !deniedByPolicy(snapshot, scope.siteId, target.page, target.element) ? operationFor(workflow, target.page, target.element) : undefined;
            if (execution && rule && !policyAllowsRule(snapshot, scope.siteId, target.page, target.element, rule))
                return errors("execution_unavailable");
            if (execution?.policy && (!rule || !snapshot || !policyCurrent(snapshot, execution)))
                return errors("execution_unavailable");
            if (execution?.policy && rule?.operation === "click" && target.element.role === "button" &&
                (observed(target)?.expanded !== false || reveal && elements.get(reveal)?.element.parentLabel !== target.element.label))
                return errors("unverified_transition");
            const valueSkill = input.steps[i].valueSkill ? skills.get(input.steps[i].valueSkill) : undefined;
            const valueReference = valueSkill?.workflow?.mode === "execute" ? { id: valueSkill.id, revision: valueSkill.versionId } : undefined;
            const valueWorkflow = valueReference && await currentExecutionSkill(db, scope, config.skillIds, valueReference);
            const valueRule = valueWorkflow && !temporary && operationFor(valueWorkflow, target.page, target.element);
            if (input.steps[i].valueSkill && (!valueReference || !valueRule || !["type", "select"].includes(valueRule.operation) || valueRule.valuePolicy?.startsWith("visitor_") || valueRule.allowedValues.length !== 1 || execution))
                return errors("unverified_transition");
            const visitorValue = input.steps[i].visitorValue;
            if (visitorValue !== undefined && (!valueReference || !valueRule || valueRule.operation !== "type" || execution || temporary ||
                !explicitNumericValue(options.question, visitorValue)))
                return errors("unverified_visitor_value");
            let completion = { type: "manual" };
            if (target.element.destination) {
                if (!destination || next && next.page.id !== destination.id || !next && reviewPage && destination.id !== reviewPage.id)
                    return errors("unverified_transition");
                completion = { type: "route", destination: destination.id };
            }
            else if (!next && execution?.policy && rule?.operation === "navigate" && exploration(snapshot, scope.siteId, target.page, target.element)) {
                completion = { type: "explore" };
            }
            else if (!next && reviewPage && target.element.role === "link" && target.page.id !== reviewPage.id) {
                completion = { type: "review_arrival", destination: reviewPage.id, destinationRevision: reviewPage.revision };
            }
            else if (!next && reviewPage && target.page.id !== reviewPage.id)
                return errors("invalid_review_page");
            else if (next && next.page.id !== target.page.id)
                return errors("unverified_transition");
            else if (reveal) {
                const dependent = elements.get(reveal);
                if (input.steps[i].selected || !dependent || next && dependent !== next || dependent.page.id !== target.page.id ||
                    dependent.page.revision !== target.page.revision || dependent.page.discoveredIds?.has(dependent.element.id) && !await currentGround(dependent) ||
                    !eligibleHighlight(dependent) || dependent.element.id === target.element.id ||
                    !["button", "menuitem", "tab", "combobox", "link", "option"].includes(target.element.role) ||
                    !relationship(dependent)) {
                    return errors("unverified_transition");
                }
                completion = { type: "visible", target: dependent.element.id };
            }
            else if (visitorValue !== undefined && valueReference) {
                completion = { type: "visitor_value", skill: valueReference, value: visitorValue };
            }
            else if (valueReference && valueRule) {
                completion = { type: "reviewed_value", skill: valueReference };
            }
            else if (input.steps[i].selected) {
                if (!["option", "tab"].includes(target.element.role))
                    return errors("unverified_transition");
                completion = { type: "selected" };
            }
            else if (input.steps[i].expanded && ["button", "combobox", "menuitem"].includes(target.element.role)) {
                completion = { type: "expanded" };
            }
            else if (rule && ["type", "select"].includes(rule.operation)) {
                completion = { type: "local_value" };
            }
            else if (input.partial && !next && ["button", "menuitem", "tab", "combobox", "link", "option", "checkbox", "radio", "switch"].includes(target.element.role)) {
                completion = { type: "observe" };
            }
            if (execution?.policy && (!rule || (rule.operation === "navigate" ? !["route", "explore"].includes(completion.type) :
                rule.operation === "click" ? !["visible", "expanded"].includes(completion.type) : completion.type !== "local_value")))
                return errors("unverified_execution_outcome");
            steps.push({ page: target.page.id, revision: target.page.revision, control: target.element.id,
                instruction: completion.type === "visitor_value" ? `Enter ${completion.value} in ${target.element.label}.` : completion.type === "reviewed_value" && valueRule ? `${valueRule.operation === "select" ? "Select" : "Enter"} “${valueRule.allowedValues[0]}” in “${target.element.label}”.` : `Use “${target.element.label}” on ${target.page.name}.`, completion,
                ...((completion.type === "local_value" && input.steps[i].confirmValue ||
                    completion.type === "explore" && exploration(snapshot, scope.siteId, target.page, target.element)?.mode === "ask") && { confirmValue: true }),
                ...(knowledge && { knowledge: knowledge.chunk, temporary: { label: target.element.label, role: target.element.role, container: target.element.container, selectors: target.element.selectors } }) });
        }
        const navigationPages = steps.filter(step => step.completion.type === "route").map(step => step.page);
        if (new Set(navigationPages).size !== navigationPages.length)
            return errors("repeated_route");
        const last = steps.at(-1);
        if (input.handoff && last.completion.type !== "local_value")
            return errors("unverified_execution_outcome");
        const review = input.handoff ? { page: last.page, revision: last.revision,
            instruction: "The approved inputs are set. Review the result and perform the final action yourself. Confirm only when finished." } :
            reviewPage ? { page: reviewPage.id, revision: reviewPage.revision,
                instruction: "Review the information on this page for your requested objective, then confirm that you have finished." } :
                workflow && !input.partial && steps.length > 1 && workflow.handoffConditions.length && steps.some(step => step.completion.type === "local_value")
                    ? { page: steps.at(-1).page, revision: steps.at(-1).revision,
                        instruction: `The approved steps are verified. Please review the outcome: ${workflow.expectedOutcome} Confirm only if it matches.` } : undefined;
        const key = JSON.stringify(input);
        const proof = evidence.add(key, { text: steps.map(step => step.instruction).join(" ") });
        const reference = plans.add(key, { task: { kind: "workflow", steps, ...(execution && { execution }), ...(review && { review }), ...(input.partial && { partial: true }) }, evidence: proof, instruction: steps[0].instruction });
        actionEvidence.set(proof, { type: "start_task", target: reference });
        return { verifiedPlan: reference, evidence: proof, instructions: steps.map(step => step.instruction) };
    });
    let progressEvidence;
    const readProgress = async () => {
        const walkthrough = options.productContext;
        const task = walkthrough ? { status: walkthrough.state, objective: walkthrough.workflow, step: walkthrough.step,
            total: walkthrough.total, instruction: walkthrough.instruction, completed: walkthrough.step - 1, remaining: walkthrough.total - walkthrough.step + 1 } : await options.task?.();
        if (!task)
            return { active: false };
        const { status, objective, instruction, step, total, completed, remaining } = task;
        const text = [`The current guidance walkthrough is on step ${step}${total ? ` of ${total}` : ""}. Its status is ${status}.`,
            objective && `The objective is ${objective}.`, instruction].filter(Boolean).join(" ");
        progressEvidence = evidence.add("progress", { text, live: true, current: options.currentProgress });
        return { active: true, status, objective, instruction, step, total, completed, remaining, evidence: progressEvidence };
    };
    let progressPromise;
    const progress = () => progressPromise ??= readProgress();
    register("get_task_progress", "Read the active walkthrough or task and its verified next instruction.", empty, "public", "read", progress);
    register("continue_task", "Read the verified continuation and explain how to confirm it using the existing guidance controls. This does not advance a step.", empty, "public", "prepare", async () => ({ ...await progress(), requiresVisitorControl: true }));
    register("cancel_guidance", "Check the current guidance and return the existing visitor-controlled cancellation path.", empty, "public", "prepare", async () => ({ ...await progress(), requiresVisitorControl: true }));
    async function resolveAction(action, work, intent) {
        if (!access.permitted || !access.canStart || access.hasActiveGuidance)
            return;
        const { target: reference } = action;
        if (action.type === "prepared") {
            const proposal = proposals.get(reference);
            return proposal && await proposal.validate(work) ? proposal : undefined;
        }
        if (action.type === "highlight_element" || action.type === "start_task" && elements.get(reference)) {
            const target = elements.get(reference);
            if (!target)
                return;
            const validate = async () => {
                if (!mayOfferHighlight() || !currentPage(target.page) || !eligibleHighlight(target) ||
                    target.element.destination && !verifiedDestination(target, await graph()))
                    return false;
                const discovered = target.page.discoveredIds?.has(target.element.id);
                const disabled = observed(target)?.enabled === false;
                const fresh = discovered || disabled ? await liveAllowed() : false;
                return (!discovered || fresh) && !(disabled && fresh) && (!discovered || target.element.selectors.length > 0 && !target.page.definition.ordinaryDiscovery || await currentGround(target));
            };
            if (!await validate())
                return;
            const navigation = target.element.destination ? await graph() : undefined;
            const location = intent === "locate_element" || action.type === "highlight_element" && intent !== "guide_workflow";
            const temporary = target.page.discoveredIds?.has(target.element.id);
            const knowledge = temporary ? ground(target) : undefined;
            if (temporary && (!location || !target.element.selectors.length || knowledge || target.page.definition.ordinaryDiscovery) && !await currentGround(target))
                return;
            const finish = action.type === "start_task" ? action.completion : undefined;
            const pending = action.type === "start_task" && action.next ? dependencies.get(action.next) : undefined;
            const nextCompletion = action.type === "start_task" ? action.nextCompletion : undefined;
            if (action.type === "start_task" && (action.next || nextCompletion) && (!pending || !nextCompletion || location || finish || !knowledge ||
                pending.parent.element.id !== target.element.id || pending.parent.page.id !== target.page.id ||
                !knowledge.reveals.some(item => item.label === pending.label && item.role === pending.role && item.action === pending.action) ||
                nextCompletion === "selected" && !["option", "tab"].includes(pending.role)))
                return;
            if (finish && (location || finish === "selected" && !["option", "tab"].includes(target.element.role) ||
                finish === "expanded" && !["button", "combobox", "menuitem", "tab", "link"].includes(target.element.role) ||
                finish === "destination" && !target.element.destination || finish !== "destination" && !!target.element.destination))
                return;
            const control = controlData(target, navigation);
            if (knowledge && (!("knowledge" in action) || !action.knowledge || action.knowledge !== control.knowledgeEvidence))
                return;
            const proof = control.evidence;
            const destination = verifiedDestination(target, navigation);
            const instruction = location ? `Look for “${target.element.label}”.` : `Use “${target.element.label}” on ${target.page.name}.`;
            const completion = location ? { type: "manual" } : destination ? { type: "route", destination: destination.id } : finish && finish !== "destination" ? { type: finish }
                : ["button", "menuitem", "tab", "combobox", "link", "option", "checkbox", "radio", "switch"].includes(target.element.role) ? { type: "observe" } : { type: "manual" };
            const plan = { evidence: proof, instruction, task: { kind: "workflow", ...(location ? { location: true } : finish ? {} : { partial: true }),
                    steps: [{ page: target.page.id, revision: target.page.revision, control: target.element.id, instruction, completion, ...(pending && nextCompletion && { pendingReveal: { label: pending.label, role: pending.role, action: pending.action, completion: nextCompletion } }), ...(knowledge && { knowledge: knowledge.chunk, temporary: { label: target.element.label, role: target.element.role, container: target.element.container, selectors: target.element.selectors } }) }] } };
            return { type: "start_task", name: target.element.label, evidence: proof, plan, target, validate };
        }
        if (action.type === "start_guide") {
            if (options.continuation)
                return;
            const skill = skills.get(reference);
            if (!skill)
                return;
            const validate = async () => {
                if (!config.guidance?.enabled || !access.pageUrl)
                    return false;
                const guide = await resolveGuide(skill);
                return !!guide && !!entryDecision(guide.definition, new URL(access.pageUrl), guide.skill.entryPath, guide.guide.buildUrl);
            };
            if (!await validate())
                return;
            const proof = evidence.add(reference, { text: `${skill.name}. ${skill.metadata.description}` });
            return { type: action.type, name: skill.name, evidence: proof, skill, validate };
        }
        const plan = plans.get(reference);
        if (!plan || options.continuation && plan.task.kind === "document" || action.type === "start_task" && (action.completion || action.knowledge || action.next || action.nextCompletion))
            return;
        const validate = async () => {
            if (plan.task.kind === "workflow" && plan.task.execution?.policy) {
                return policyCurrent(await loadExecutionPolicy(db, scope.orgId, scope.siteId), plan.task.execution);
            }
            return plan.task.kind !== "document" ||
                (await activeDocumentSteps(db, { ...scope, sourceIds: config.sourceIds }, plan.task.chunk)).length > 1;
        };
        if (!await validate())
            return;
        return { type: action.type, name: plan.navigation?.destination.name ?? "Documented procedure", evidence: plan.evidence, plan, validate };
    }
    function hasActionReference(action) {
        switch (action.type) {
            case "prepared": return !!proposals.get(action.target);
            case "highlight_element": return !!elements.get(action.target);
            case "start_guide": return !!skills.get(action.target);
            case "start_task": return !!plans.get(action.target) || !!elements.get(action.target);
        }
    }
    async function prepare(action, work, error, label) {
        const resolved = await resolveAction(action, work);
        return resolved ? { proposal: proposals.add(action.type + "/" + action.target, resolved),
            evidence: resolved.evidence, label, requiresAcceptance: true } : errors(error);
    }
    register("highlight_element", "Check whether an approved current-page control can be offered. For a known target use the direct final action. Execution requires visitor acceptance and screen access.", z.object({ element: ref }).strict(), "interface", "prepare", (input, work) => prepare({ type: "highlight_element", target: input.element }, work, "highlight_unavailable", "Show me where"));
    register("start_guide", "Check an eligible published guide and its entry. Prefer passing a known guide reference to the final decision.", z.object({ guide: ref }).strict(), "guidance", "prepare", (input, work) => prepare({ type: "start_guide", target: input.guide }, work, "guide_unavailable", "Guide me"));
    register("start_task", "Check a verified plan. Prefer passing the plan reference to the final decision.", z.object({ plan: ref }).strict(), "interface", "prepare", (input, work) => prepare({ type: "start_task", target: input.plan }, work, "task_unavailable", "Guide me through this"));
    function allowed(permission) {
        return access.permitted && (permission !== "guidance" || !!config.guidance?.enabled && !options.continuation);
    }
    async function initialPage() {
        if (!access.permitted || !page)
            return;
        const terms = initialTerms;
        const candidates = page.definition.elements.filter(item => item.readable && item.category !== "Content")
            .map(element => ({ pageId: page.id, element, lexical: elementRank(terms, element) + (policy?.policy.enabled ? entityMatch(initialQuery, element.label) : 0) }));
        const semantic = candidates.some(({ element }) => strongInterfaceMatch(terms, element)) ? undefined
            : await searchSemantics(options.question, candidates.filter(({ element }) => !page.discoveredIds?.has(element.id)), signal);
        candidates.sort((a, b) => (b.lexical + (semantic?.get(b.element) ?? 0) + Number(!!page.grounding?.[b.element.id]) * 3) - (a.lexical + (semantic?.get(a.element) ?? 0) + Number(!!page.grounding?.[a.element.id]) * 3));
        const selected = candidates.slice(0, 6);
        const navigation = selected.some(({ element, lexical }) => element.destination && (lexical > 0 || policy?.policy.enabled)) ? await graph() : undefined;
        const live = await liveAllowed();
        const controls = await Promise.all(selected.map(async ({ element }) => {
            const control = controlData({ page, element }, navigation, live, true);
            if (!control.execution || !control.highlightable || options.continuation || control.execution.operation === "click" && element.role !== "button")
                return control;
            const proposal = await execute({ id: "policy-candidate", name: "plan_workflow",
                arguments: { autonomous: true, steps: [{ element: control.ref, ...(control.knowledgeEvidence && { knowledge: control.knowledgeEvidence }),
                            ...(control.execution.operation === "click" && { expanded: true }) }] } }, false);
            return "verifiedPlan" in proposal && typeof proposal.verifiedPlan === "string"
                ? { ...control, verifiedPlan: proposal.verifiedPlan } : control;
        }));
        while (Buffer.byteLength(JSON.stringify(controls)) > 2_200)
            controls.pop();
        const heading = page.definition.elements.filter(item => item.readable && item.role === "heading")
            .sort((a, b) => elementRank(terms, b) - elementRank(terms, a)).slice(0, 4).map(item => item.label);
        const description = excerpt(page.definition.description, 240);
        const exact = policy?.policy.enabled ? selected.filter(({ element }) => entityMatch(initialQuery, element.label) > 0) : [];
        const conflicting = exact.filter(({ element }) => exact.some(other => other.element.id !== element.id && other.element.label.toLowerCase() === element.label.toLowerCase()));
        return { ...pageData(page), description, headings: heading,
            ...(conflicting.length && { ambiguousControls: conflicting.slice(0, 4).map(({ element }) => ({ label: element.label, parent: element.parentLabel, role: element.role })) }),
            evidence: evidence.add(pageRef(page) + "/content", { text: [page.name, description, ...heading].join(". ") }),
            controls, moreControls: candidates.length > controls.length };
    }
    async function reachableExecutionControls() {
        if (!page || !policy?.policy.enabled || !mayOfferHighlight() || options.continuation)
            return;
        const navigation = await graph();
        if (!navigation)
            return;
        const queue = [page.id];
        const visited = new Set(queue);
        const controls = [];
        for (let index = 0; index < queue.length && index < 4; index++) {
            const source = navigation.approvedPages.find(item => item.id === queue[index]);
            if (!source?.definition.liveEnabled)
                continue;
            for (const element of source.definition.elements) {
                const rule = policyOperation(policy, scope.siteId, source, element);
                if (!rule || !element.selectors.length || element.role === "button" || !eligibleHighlight({ page: source, element }))
                    continue;
                const destination = verifiedDestination({ page: source, element }, navigation);
                const explore = rule.operation === "navigate" && !destination && exploration(policy, scope.siteId, source, element);
                if (rule.operation === "navigate" && !explore && (!destination?.definition.liveEnabled || visited.has(destination.id)))
                    continue;
                if (destination && rule.operation === "navigate") {
                    visited.add(destination.id);
                    queue.push(destination.id);
                }
                if (source.id === page.id)
                    continue;
                const ref = elements.add(pageRef(source) + "/" + element.id, { page: source, element });
                controls.push({ ref, page: source.route, label: element.label, operation: rule.operation,
                    destination: destination?.route, ...(explore && { explore: true }), valuePolicy: rule.valuePolicy,
                    choices: rule.valuePolicy === "visitor_choice" ? rule.allowedValues : undefined });
                if (controls.length >= 8 || Buffer.byteLength(JSON.stringify(controls)) > 1600)
                    return controls;
            }
        }
        return controls.length ? controls : undefined;
    }
    async function initialContext() {
        await getPolicy();
        const currentPage = await initialPage();
        const reachableOperations = await reachableExecutionControls();
        const confident = page?.definition.elements.some(element => element.readable && !page.discoveredIds?.has(element.id) && strongInterfaceMatch(initialTerms, element));
        const progressResult = access.hasActiveGuidance || options.productContext || options.continuation ? await progress() : undefined;
        // Use the same registered searches and cache as progressive tool expansion.
        // An obvious interface match can proceed without speculative document retrieval.
        const query = initialQuery.trim().slice(0, 180);
        const lookup = async (name, count) => {
            if (!query)
                return;
            const result = await execute({ id: "initial-" + name, name, arguments: { query, limit: count } }, false);
            return "items" in result ? result.items : undefined;
        };
        const [knowledge, skills] = access.permitted && !access.hasActiveGuidance && !options.productContext ? await Promise.all([
            config.sourceIds.length && (!confident || !!options.trustedContext || !!pendingClarification) ? lookup("search_knowledge", 3) : undefined,
            !options.continuation && config.guidance?.enabled && config.skillIds?.length ? lookup("search_skills", 2) : undefined,
        ]) : [];
        options.localTrace?.record("initial_lookups", { skippedForInterface: !!confident && !options.trustedContext,
            permitted: access.permitted, knowledgeItems: Array.isArray(knowledge) ? knowledge.length : 0,
            skillItems: Array.isArray(skills) ? skills.length : 0 });
        const capabilityText = access.permitted ? `${config.sourceIds.length ? "I can answer questions using the published help content. " : ""}I can guide you through verified controls on eligible pages. ${policy?.policy.enabled ? "Automatic execution can use administrator-reviewed interface operations without a Skill, with separate visitor consent. Unverified or restricted actions require manual guidance." : "Automatic execution is limited to reviewed Skill operations and approved values, with separate visitor consent."}` : undefined;
        const agentCapabilities = capabilityText ? { text: capabilityText,
            evidence: evidence.add("agent-capabilities", { text: capabilityText, renderedFact: capabilityText }) } : undefined;
        return { ...(policy?.policy.enabled && { autonomousExecution: true }), currentPage, reachableOperations, relevantKnowledge: knowledge, relevantSkills: skills, progress: progressResult, agentCapabilities };
    }
    function bounded(result, size, start) {
        // Omit undefined optional properties before checking the JSON result boundary.
        const clean = JSON.parse(JSON.stringify(result));
        if (Buffer.byteLength(JSON.stringify(clean)) <= size)
            return clean;
        for (const key of ["items", "controls", "steps"]) {
            const values = clean[key];
            if (!Array.isArray(values) || key === "steps" && clean.reachable === true)
                continue;
            while (values.length && Buffer.byteLength(JSON.stringify(clean)) > size)
                values.pop();
            if (key === "items" && "nextOffset" in clean || key === "steps" && "nextOffset" in clean)
                clean.nextOffset = start + values.length;
        }
        if (Buffer.byteLength(JSON.stringify(clean)) <= size)
            return { ...clean, truncated: true };
        return errors("result_too_large");
    }
    async function execute(call, record = true) {
        const started = performance.now();
        const tool = tools.get(call.name);
        if (!tool) {
            trace.push({ name: "unknown", arguments: [], durationMs: 0, error: "unknown_tool" });
            return errors("unknown_tool");
        }
        const args = call.arguments;
        const keys = args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args) : [];
        if (!allowed(tool.permission)) {
            trace.push({ name: call.name, arguments: [], durationMs: 0, error: "permission_unavailable" });
            return errors("permission_unavailable");
        }
        const key = call.name + JSON.stringify(args && typeof args === "object" && !Array.isArray(args)
            ? Object.fromEntries(keys.sort().map(key => [key, args[key]])) : args);
        const cached = cache.has(key);
        const work = AbortSignal.any([signal, AbortSignal.timeout(tool.timeout)]);
        if (!cached)
            cache.set(key, withinSignal(tool.run(args, work), work).then(result => {
                const offset = args && typeof args === "object" && "offset" in args && typeof args.offset === "number" ? args.offset : 0;
                const checked = bounded(result, tool.resultLimit, offset);
                return resultSchema.safeParse(checked).success ? checked : errors("invalid_tool_output");
            }).catch(() => errors(work.aborted ? "tool_timeout" : "tool_failed")));
        const result = await cache.get(key);
        if (!cached && call.name === "search_knowledge")
            knowledgeMs += performance.now() - started;
        if (options.localTrace) {
            const refs = Array.isArray(result.items) ? result.items.flatMap(item => item && typeof item === "object" && "ref" in item && typeof item.ref === "string" ? [item.ref] : []) : [];
            const suppliedChunks = call.name === "search_knowledge" ? refs.map(ref => documents.get(ref)?.chunkId ?? "") : [];
            options.localTrace.record("tool_result", { name: call.name, initial: !record, cached,
                durationMs: Math.round(performance.now() - started), error: typeof result.error === "string" ? result.error : undefined,
                refs, suppliedChunks });
        }
        if (record)
            trace.push({ name: call.name, arguments: keys.filter(key => ["query", "limit", "offset", "kind", "role", "page", "element", "destination", "route", "document", "plan", "guide"].includes(key)),
                durationMs: Math.round(performance.now() - started), cached, resultCount: Array.isArray(result.items) ? result.items.length : undefined,
                error: typeof result.error === "string" ? result.error : undefined });
        return result;
    }
    const definitions = [...tools.values()].filter(tool => allowed(tool.permission) && (config.skillIds?.length || !["search_skills", "list_guides", "get_guide_details"].includes(tool.definition.name)) && !["highlight_element", "start_guide", "start_task", "continue_task", "cancel_guidance"].includes(tool.definition.name)).map(tool => {
        if (tool.definition.name !== "create_guidance_plan")
            return tool.definition;
        const parameters = z.toJSONSchema(z.object({ kind: z.literal("document"), document: ref }).strict(), { io: "input" });
        delete parameters.$schema;
        return { ...tool.definition, parameters };
    });
    return { definitions,
        evidence, initialPage, initialContext, resolveAction, hasActionReference, execute,
        isProgressEvidence: (approved) => !!progressEvidence && approved.has(progressEvidence),
        supportsAction: (proposal, approved) => approved.has(proposal.evidence) ||
            proposal.type === "start_task" && proposal.target && [...approved].some(proof => {
                const reference = actionEvidence.get(proof);
                return reference?.type === "start_task" && elements.get(reference.target) === proposal.target;
            }),
        referencedActions: (approved) => [...approved].flatMap(proof => actionEvidence.get(proof) ?? []),
        isRead: (name) => tools.get(name)?.effect !== "prepare",
        embeds, trace, knowledge, get knowledgeMs() { return Math.round(knowledgeMs); }, get skills() { return skillMetrics; } };
}
//# sourceMappingURL=tools.js.map