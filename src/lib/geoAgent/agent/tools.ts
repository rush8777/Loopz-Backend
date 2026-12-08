import { z } from "zod";
import type { AiToolCall, AiToolDefinition } from "../../ai/providers/types.js";
import type { InterfaceElement } from "../../interfaceKnowledge/contracts.js";
import { shortestPaths, type NavigationPlan } from "../../interfaceKnowledge/navigation.js";
import { currentPublicChunk } from "../../knowledge/retrieval.js";
import { entryDecision, resolveGuidanceGuide } from "../guidance.js";
import { canHighlight } from "../highlight.js";
import { activeDocumentSteps, documentedSteps, graphPlan, type TaskPlan } from "../task.js";
import { requestEmbeddings } from "../queryEmbeddings.js";
import { retrieveGeoKnowledge, withinSignal } from "../adaptiveRetrieval.js";
import { retrieveSkills, type SkillSearchResult } from "../../skills/retrieval.js";
import { sameWithTypo } from "../../skills/ranking.js";
import { clipEvidence, plainEvidence } from "../evidence.js";
import type { AgentOptions, AgentPage } from "./context.js";
import { References, type Evidence } from "./grounding.js";

type Document = Awaited<ReturnType<typeof retrieveGeoKnowledge>>["matches"][number];
type Skill = SkillSearchResult["eligibleActions"][number];
type Element = { page: AgentPage; element: InterfaceElement };
type Plan = { task: TaskPlan; evidence: string; instruction: string; navigation?: NavigationPlan };
type Proposal = {
  name: string; evidence: string; validate(signal: AbortSignal): Promise<boolean>;
} & ({ type: "highlight_element"; target: Element } | { type: "start_guide"; skill: Skill } | { type: "start_task"; plan: Plan });

type ToolResult = Record<string, unknown>;
type Tool = { definition: AiToolDefinition; permission: "public" | "interface" | "guidance" | "screen";
  effect: "read" | "prepare"; timeout: number; resultLimit: number;
  run(input: unknown, signal: AbortSignal): Promise<ToolResult>;
};
const resultSchema = z.record(z.string(), z.json());
const empty = z.object({}).strict();
const ref = z.string().regex(/^[a-f0-9]{32}$/);
const query = z.string().trim().min(1).max(180);
const offset = z.number().int().min(0).max(480).default(0);
const limit = z.number().int().min(1).max(8).default(5);
const pageInput = z.object({ page: ref.optional(), offset, limit }).strict();
const errors = (error: string) => ({ error });
const excerpt = (text: string, size = 480) => plainEvidence(text).slice(0, size);
const tokens = (text: string) => [...new Set(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 100);

function rank(terms: string[], text: string) {
  const available = tokens(text);
  return terms.reduce((score, word) => score + (available.includes(word) ? 3
    : word.length > 3 && available.some(candidate => sameWithTypo(word, candidate)) ? 1 : 0), 0);
}

export function agentTools(options: AgentOptions, signal: AbortSignal) {
  const { access, db, scope, config, page, screen } = options;
  const evidence = new References<Evidence>();
  const pages = new References<AgentPage>();
  const elements = new References<Element>();
  const documents = new References<Document>();
  const skills = new References<Skill>();
  const plans = new References<Plan>();
  const routes = new References<NavigationPlan>();
  const proposals = new References<Proposal>();
  const tools = new Map<string, Tool>();
  const embeds = requestEmbeddings(options.embedder, signal);
  const trace: { name: string; arguments: string[]; durationMs: number; resultCount?: number; error?: string; cached?: boolean }[] = [];
  const knowledge = new Map<string, Document>();
  const cache = new Map<string, Promise<ToolResult>>();
  let skillMetrics: Pick<SkillSearchResult, "candidates" | "eligibleCount" | "retrievalMs" | "degraded"> | undefined;
  let graphPromise: ReturnType<NonNullable<AgentOptions["navigation"]>> | undefined;
  const graph = () => graphPromise ??= options.navigation?.();
  const pageRef = (item: AgentPage) => pages.add(item.id + "/" + item.revision, item);
  const pickPage = (reference?: string) => reference ? pages.get(reference) : page;
  const currentPage = (item: AgentPage) => item.id === page?.id && item.revision === page.revision;
  const pageData = (item: AgentPage) => ({ ref: pageRef(item), name: item.name, route: item.route });
  const sameObservation = () => !!screen?.observedAt && Date.now() - screen.observedAt <= 30_000;
  const liveAllowed = () => screen?.consent && sameObservation() ? screen.current() : Promise.resolve(false);
  const observed = (target: Element) => currentPage(target.page) && sameObservation()
    ? screen?.observation?.elements.find(item => item.id === target.element.id) : undefined;
  const eligibleHighlight = (target: Element) => target.page.definition.liveEnabled && canHighlight(target.element) &&
    target.page.definition.elements.filter(other => other.readable && other.label === target.element.label
      && other.role === target.element.role && other.parentLabel === target.element.parentLabel && other.container === target.element.container
      && (!target.element.selectors.length || other.selectors.some(selector => target.element.selectors.includes(selector)))).length === 1;
  const verifiedDestination = (target: Element, navigation: Awaited<ReturnType<typeof graph>>) => target.element.destination
    ? navigation?.routes.get(target.element.destination) ?? undefined : undefined;

  const controlData = (target: Element, navigation: Awaited<ReturnType<typeof graph>>, live = false) => {
    const { page, element } = target;
    const key = pageRef(page) + "/" + element.id;
    const destination = verifiedDestination(target, navigation);
    const label = element.label;
    const text = [`${label} is an approved ${element.role} on ${page.name}.`,
      element.parentLabel && `It is under ${element.parentLabel}.`, element.region && `Its approved position is ${element.region}.`,
      destination && `${label} opens ${destination.name}.`, element.description].filter(Boolean).join(" ");
    const observation = live ? observed(target) : undefined;
    const liveText = observation && [`${label} is visible on the current screen.`,
      observation.position && `${label} is in the ${observation.position} position.`,
      observation.enabled !== undefined && `${label} is ${observation.enabled ? "enabled" : "disabled"}.`,
      observation.expanded !== undefined && `${label} is ${observation.expanded ? "open" : "closed"}.`,
      observation.required === true && `${label} is required.`].filter(Boolean).join(" ");
    return { ref: elements.add(key, target), evidence: evidence.add(key + "/approved", { text }), label, role: element.role,
      description: element.description, parent: element.parentLabel, region: element.region,
      page: pageData(page), destination: destination ? { verified: true, ...pageData(destination) } : element.role === "link" ? { verified: false } : undefined,
      highlightable: eligibleHighlight(target) && (!element.destination || !!destination) && observation?.enabled !== false,
      ...(observation && liveText && { live: { observed: true, position: observation.position, enabled: observation.enabled,
        expanded: observation.expanded, required: observation.required,
        evidence: evidence.add(key + "/observed", { text: liveText, live: true, current: liveAllowed }) } }),
    };
  };

  function register<S extends z.ZodType>(name: string, description: string, schema: S,
    permission: Tool["permission"], effect: Tool["effect"], handler: (data: z.infer<S>, signal: AbortSignal) => Promise<ToolResult>) {
    const parameters = z.toJSONSchema(schema, { io: "input" });
    delete parameters.$schema;
    tools.set(name, {
      definition: { name, description, parameters }, permission, effect, timeout: 4_500, resultLimit: 3_800,
      async run(input, work) {
        const parsed = schema.safeParse(input);
        if (!parsed.success) return errors("invalid_arguments");
        return handler(parsed.data, work);
      },
    });
  }

  register("get_screen_context", "Read approved current page and available live screen observations. Static controls do not imply current visibility.", empty, "interface", "read", async () => {
    if (!page) return { available: false, limitation: "No approved page or live observation is available." };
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

  register("get_page_content", "Read approved page description, headings and readable content. Omit page to use the current page.", pageInput, "interface", "read", async input => {
    const selected = pickPage(input.page);
    if (!selected) return errors("page_unavailable");
    const approved = selected.definition.elements.filter(item => item.readable && item.category === "Content");
    const summary = `${selected.name}. ${selected.definition.description}`;
    return { page: pageData(selected), description: selected.definition.description,
      evidence: evidence.add(pageRef(selected) + "/content", { text: summary }),
      items: approved.slice(input.offset, input.offset + input.limit).map(element => controlData({ page: selected, element }, undefined)),
      nextOffset: input.offset + input.limit < approved.length ? input.offset + input.limit : null };
  });

  register("search_interface", "Rank approved pages or controls by search terms. Query labels, role, sections, descriptions and navigation destinations.", z.object({
    query, page: ref.optional(), role: z.string().max(32).optional(), kind: z.enum(["page", "element"]).optional(), limit,
  }).strict(), "interface", "read", async input => {
    const navigation = await graph();
    const selected = input.page ? pickPage(input.page) : undefined;
    if (input.page && !selected) return errors("page_unavailable");
    const available = selected ? [selected] : navigation?.approvedPages ?? (page ? [page] : []);
    const terms = tokens(input.query);
    const matches = available.flatMap<{ score: number; data: () => object }>(item => [
      ...(input.kind !== "element" && !input.role ? [{ score: rank(terms, item.name) * 3 + rank(terms, item.route + " " + item.definition.description),
        data: () => ({ kind: "page", page: pageData(item), description: item.definition.description, evidence: evidence.add(pageRef(item) + "/content",
          { text: `${item.name}. ${item.definition.description}` }) }) }] : []),
      ...(input.kind === "page" ? [] : item.definition.elements.filter(element => element.readable && (!input.role || input.role === element.role)).map(element => ({
        score: rank(terms, element.label) * 3 + rank(terms, [item.name, element.description, element.role, element.parentLabel,
          verifiedDestination({ page: item, element }, navigation)?.name].filter(Boolean).join(" ")),
        data: () => ({ kind: "element", ...controlData({ page: item, element }, navigation) }),
      }))),
    ]).filter(item => item.score > 0).sort((a, b) => b.score - a.score);
    return { items: matches.slice(0, input.limit).map(item => ({ ...item.data(), score: item.score })) };
  });

  register("list_highlightable_elements", "List approved highlightable controls on an eligible page. Live state is available only with fresh consent.", pageInput, "interface", "read", async input => {
    const selected = pickPage(input.page);
    if (!selected) return errors("page_unavailable");
    const navigation = await graph();
    const live = currentPage(selected) && await liveAllowed();
    const targets = selected.definition.elements.map(element => ({ page: selected, element })).filter(target => eligibleHighlight(target)
      && (!target.element.destination || !!verifiedDestination(target, navigation)));
    return { items: targets.slice(input.offset, input.offset + input.limit).map(target => controlData(target, navigation, live)),
      nextOffset: input.offset + input.limit < targets.length ? input.offset + input.limit : null, screenAccess: live };
  });

  register("inspect_element", "Inspect an approved control and its verified destination and permitted live state, using a returned element reference.",
    z.object({ element: ref }).strict(), "interface", "read", async input => {
      const target = elements.get(input.element);
      if (!target) return errors("invalid_reference");
      return { item: controlData(target, await graph(), currentPage(target.page) && await liveAllowed()) };
    });

  register("search_knowledge", "Search the configured public product knowledge. Reformulate the query or try another tool if results are insufficient.",
    z.object({ query, limit }).strict(), "public", "read", async (input, work) => {
      const { matches } = await retrieveGeoKnowledge(db, embeds.embedder,
        { ...scope, publicOnly: true, question: input.query, sourceIds: config.sourceIds, topK: input.limit, signal: work }, false, () => {});
      work.throwIfAborted();
      return { items: matches.map(item => {
        knowledge.set(item.chunkId, item);
        const citation = { documentId: item.documentId, title: item.title, url: item.url };
        const reference = documents.add(item.chunkId, item);
        const text = clipEvidence(plainEvidence(item.content), 580);
        return { ref: reference, title: item.title, section: item.heading, excerpt: text, numberedProcedure: documentedSteps(item.content).length > 1,
          evidence: evidence.add(reference, { text: `${item.title}. ${text}`, citation,
            current: () => currentPublicChunk(db, { ...scope, sourceIds: config.sourceIds }, item.chunkId) }) };
      }) };
    });

  function resolveGuide(skill: Skill) {
    return resolveGuidanceGuide(db, scope, { skillId: skill.id, skillRevision: skill.versionId }, config.skillIds, access.origin, access.verifiedIdentity);
  }

  async function skillResults(text: string, start: number, count: number, work: AbortSignal, list: boolean) {
    const found = await retrieveSkills(db, scope, config.skillIds ?? [], text,
      { origin: access.origin, verifiedIdentity: access.verifiedIdentity, inspect: access.preview, permitted: access.permitted },
      embeds.embedder, work, list && !text);
    work.throwIfAborted();
    skillMetrics = found;
    return { items: found.eligibleActions.slice(start, start + count).map(skill => {
      const ref = skills.add(skill.id + "/" + skill.versionId, skill);
      const { name, description, intentExamples } = skill.metadata;
      return { ref, name, description, intentExamples: intentExamples.slice(0, 2), guideAvailable: true, score: skill.score,
        evidence: evidence.add(ref, { text: `${name}. ${description}`, current: async () => !!await resolveGuide(skill) }) };
    }), nextOffset: start + count < found.eligibleCount ? start + count : null };
  }

  register("search_skills", "Search the eligible Geo skills and their associated published walkthroughs. Results are ranked suggestions.",
    z.object({ query, limit }).strict(), "guidance", "read", (input, work) => skillResults(input.query, 0, input.limit, work, false));
  register("list_guides", "List published guides enabled for Geo and eligible for this visitor. Search is optional.",
    z.object({ query: query.optional(), offset, limit }).strict(), "guidance", "read", async (input, work) => {
      const result = await skillResults(input.query ?? "", input.offset, input.limit, work, true);
      const items = await Promise.all(result.items.map(async item => {
        const guide = await resolveGuide(skills.get(item.ref)!);
        if (!guide) return null;
        const entry = access.pageUrl && entryDecision(guide.definition, new URL(access.pageUrl), guide.skill.entryPath, guide.guide.buildUrl);
        return { ...item, entry: entry ? entry.mode : "unverified", prerequisites: guide.skill.metadata.preconditions };
      }));
      return { ...result, items: items.filter(Boolean) };
    });

  register("get_guide_details", "Read the scope, approved instructions and current entry availability of an eligible guide.",
    z.object({ guide: ref, offset, limit }).strict(), "guidance", "read", async input => {
      const skill = skills.get(input.guide);
      const guide = skill && await resolveGuide(skill);
      if (!guide || !skill) return errors("guide_unavailable");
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

  register("get_navigation_links", "List approved links and distinguish links with a verified, eligible destination.",
    pageInput, "interface", "read", async input => {
      const selected = pickPage(input.page);
      if (!selected) return errors("page_unavailable");
      const navigation = await graph();
      const links = selected.definition.elements.filter(element => element.readable && element.role === "link");
      return { page: pageData(selected), items: links.slice(input.offset, input.offset + input.limit).map(element => controlData({ page: selected, element }, navigation)),
        nextOffset: input.offset + input.limit < links.length ? input.offset + input.limit : null };
    });

  register("plan_navigation", "Find a verified route to an approved destination page. A returned verifiedPlan can be passed directly to start_task.",
    z.object({ destination: ref }).strict(), "interface", "read", async input => {
      const target = pages.get(input.destination);
      const navigation = await graph();
      if (!target || !page || !navigation?.pages.some(item => currentPage(item))) return errors("route_unavailable");
      if (currentPage(target)) {
        return { reachable: true, alreadyThere: true, destination: pageData(target),
          evidence: evidence.add("current-page", { text: `The current page is ${target.name}.` }) };
      }
      const steps = shortestPaths(navigation, page.id).get(target.id);
      if (!steps?.length || steps.at(-1)?.to.revision !== target.revision) return { reachable: false, limitation: "No verified eligible route." };
      const planned: NavigationPlan = { schemaVersion: 1, destination: target, steps };
      const reference = routes.add(input.destination, planned);
      const instructions = steps.map(({ from, to, control }) => `From ${from.name}, select “${control.label}” to open ${to.name}.`);
      const proof = evidence.add(reference, { text: instructions.join(" ") });
      const verifiedPlan = access.canStart ? plans.add(reference, { task: graphPlan(planned), evidence: proof,
        instruction: instructions[0], navigation: planned }) : undefined;
      return { reachable: true, ref: reference, verifiedPlan, destination: pageData(target), evidence: proof,
        steps: steps.map(({ from, to, control }, i) => ({ from: pageData(from), to: pageData(to),
          control: elements.add(pageRef(from) + "/" + control.id, { page: from, element: control }), instruction: instructions[i] })) };
    });

  register("create_guidance_plan", "Validate an existing verified route or numbered approved procedure. Arbitrary ordered controls are unsupported by the widget runtime.",
    z.object({ kind: z.enum(["route", "document"]), route: ref.optional(), document: ref.optional() }).strict(), "interface", "prepare", async input => {
      if (input.kind === "route" ? !input.route || !!input.document : !input.document || !!input.route) return errors("invalid_arguments");
      if (!access.canStart) return errors("active_guidance");
      if (input.kind === "route") {
        const navigation = routes.get(input.route!);
        if (!navigation) return errors("invalid_reference");
        const instructions = navigation.steps.map(({ from, to, control }) => `From ${from.name}, select “${control.label}” to open ${to.name}.`);
        const plan = { task: graphPlan(navigation), evidence: evidence.add(input.route!, { text: instructions.join(" ") }), navigation,
          instruction: instructions[0] };
        return { ref: plans.add(input.route!, plan), evidence: plan.evidence, instruction: plan.instruction };
      }
      const item = documents.get(input.document!);
      if (!item) return errors("invalid_reference");
      const steps = await activeDocumentSteps(db, { ...scope, sourceIds: config.sourceIds }, item.chunkId);
      if (steps.length < 2) return errors("procedure_unavailable");
      const citation = { documentId: item.documentId, title: item.title, url: item.url };
      const proof = evidence.add(input.document!, { text: `${item.title}. ${steps.map(step => step.text).join(" ")}`, citation,
        current: () => currentPublicChunk(db, { ...scope, sourceIds: config.sourceIds }, item.chunkId) });
      const plan: Plan = { task: { kind: "document", chunk: item.chunkId }, evidence: proof, instruction: steps[0].text };
      return { ref: plans.add(input.document!, plan), evidence: plan.evidence, instruction: plan.instruction };
    });

  const progress = async () => {
    const walkthrough = options.productContext;
    const task = walkthrough ? { status: walkthrough.state, objective: walkthrough.workflow, step: walkthrough.step,
      total: walkthrough.total, instruction: walkthrough.instruction, completed: walkthrough.step - 1, remaining: walkthrough.total - walkthrough.step + 1 } : await options.task?.();
    if (!task) return { active: false };
    const { status, objective, instruction, step, total, completed, remaining } = task;
    const text = [`The current guidance walkthrough is on step ${step}${total ? ` of ${total}` : ""}. Its status is ${status}.`,
      objective && `The objective is ${objective}.`, instruction].filter(Boolean).join(" ");
    return { active: true, status, objective, instruction, step, total, completed, remaining,
      evidence: evidence.add("progress", { text, live: true }) };
  };
  register("get_task_progress", "Read the active walkthrough or task and its verified next instruction.", empty, "public", "read", progress);
  register("continue_task", "Read the verified continuation and explain how to confirm it using the existing guidance controls. This does not advance a step.",
    empty, "public", "prepare", async () => ({ ...await progress(), requiresVisitorControl: true }));
  register("cancel_guidance", "Check the current guidance and return the existing visitor-controlled cancellation path.",
    empty, "public", "prepare", async () => ({ ...await progress(), requiresVisitorControl: true }));

  register("highlight_element", "Prepare a Show me where offer for an authorized current-page control. Visitor acceptance is required.",
    z.object({ element: ref }).strict(), "screen", "prepare", async input => {
      const target = elements.get(input.element);
      const validate = async () => !!target && currentPage(target.page) && eligibleHighlight(target) && observed(target)?.enabled !== false
        && (!target.element.destination || !!verifiedDestination(target, await graph())) && !!screen?.consent && await screen.current();
      if (access.hasActiveGuidance || !target || !await validate()) return errors("highlight_unavailable");
      const data = controlData(target, await graph());
      return { proposal: proposals.add(input.element, { type: "highlight_element", name: target.element.label, evidence: data.evidence, target, validate }),
        evidence: data.evidence, label: "Show me where", requiresAcceptance: true };
    });
  register("start_guide", "Prepare a Guide me offer using a returned guide or skill reference. Visitor acceptance is required.",
    z.object({ guide: ref }).strict(), "guidance", "prepare", async input => {
      const skill = skills.get(input.guide);
      const validate = async () => {
        if (!skill || !access.canStart || !config.guidance?.enabled || !access.pageUrl) return false;
        const guide = await resolveGuide(skill);
        return !!guide && !!entryDecision(guide.definition, new URL(access.pageUrl), guide.skill.entryPath, guide.guide.buildUrl);
      };
      if (!skill || !await validate()) return errors("guide_unavailable");
      const proof = evidence.add(input.guide, { text: `${skill.name}. ${skill.metadata.description}` });
      return { proposal: proposals.add(input.guide, { type: "start_guide", name: skill.name, evidence: proof, skill, validate }),
        evidence: proof, label: "Guide me", requiresAcceptance: true };
    });
  register("start_task", "Prepare a Guide me through this offer using a validated guidance-plan reference. Visitor acceptance is required.",
    z.object({ plan: ref }).strict(), "interface", "prepare", async input => {
      const plan = plans.get(input.plan);
      const validate = async () => !!plan && access.canStart && (plan.task.kind === "route" ||
        (await activeDocumentSteps(db, { ...scope, sourceIds: config.sourceIds }, plan.task.chunk)).length > 1);
      if (!plan || !await validate()) return errors("task_unavailable");
      return { proposal: proposals.add(input.plan, { type: "start_task", name: plan.navigation?.destination.name ?? "Documented procedure",
        evidence: plan.evidence, plan, validate }), evidence: plan.evidence, label: "Guide me through this", requiresAcceptance: true };
    });

  function allowed(permission: Tool["permission"]) {
    if (!access.permitted) return false;
    if (permission === "screen") return !!page && !!screen?.consent;
    if (permission === "interface") return true;
    if (permission === "guidance") return !!config.guidance?.enabled;
    return true;
  }

  function bounded(result: ToolResult, size: number, start: number) {
    // Omit undefined optional properties before checking the JSON result boundary.
    const clean = JSON.parse(JSON.stringify(result)) as ToolResult;
    if (Buffer.byteLength(JSON.stringify(clean)) <= size) return clean;
    for (const key of ["items", "controls", "steps"] as const) {
      const values = clean[key];
      if (!Array.isArray(values) || key === "steps" && clean.reachable === true) continue;
      while (values.length && Buffer.byteLength(JSON.stringify(clean)) > size) values.pop();
      if (key === "items" && "nextOffset" in clean || key === "steps" && "nextOffset" in clean) clean.nextOffset = start + values.length;
    }
    if (Buffer.byteLength(JSON.stringify(clean)) <= size) return { ...clean, truncated: true };
    return errors("result_too_large");
  }

  async function execute(call: AiToolCall) {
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
      ? Object.fromEntries(keys.sort().map(key => [key, (args as Record<string, unknown>)[key]])) : args);
    const cached = cache.has(key);
    const work = AbortSignal.any([signal, AbortSignal.timeout(tool.timeout)]);
    if (!cached) cache.set(key, withinSignal(tool.run(args, work), work).then(result => {
      const offset = args && typeof args === "object" && "offset" in args && typeof args.offset === "number" ? args.offset : 0;
      const checked = bounded(result, tool.resultLimit, offset);
      return resultSchema.safeParse(checked).success ? checked : errors("invalid_tool_output");
    }).catch(() => errors(work.aborted ? "tool_timeout" : "tool_failed")));
    const result = await cache.get(key)!;
    trace.push({ name: call.name, arguments: keys.filter(key => ["query", "limit", "offset", "kind", "role", "page", "element", "destination", "route", "document", "plan", "guide"].includes(key)),
      durationMs: Math.round(performance.now() - started), cached, resultCount: Array.isArray(result.items) ? result.items.length : undefined,
      error: typeof result.error === "string" ? result.error : undefined });
    return result;
  }

  return { definitions: [...tools.values()].filter(tool => allowed(tool.permission)).map(tool => tool.definition),
    evidence, proposals, execute, isRead: (name: string) => tools.get(name)?.effect !== "prepare",
    embeds, trace, knowledge, get skills() { return skillMetrics; } };
}
