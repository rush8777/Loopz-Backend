// Scripted model for exercising real tools over the existing public chat and preview routes.
import { randomUUID } from "node:crypto";
import type { ActionReference, ResponseDecision } from "../../src/lib/geoAgent/agent/grounding.js";
import type { AiAgentInput, AiAgentResult, AiProvider } from "../../src/lib/ai/providers/types.js";

type Item = { ref: string; evidence: string; knowledgeEvidence?: string; nextCandidates?: {ref: string; label: string; role: string}[]; parent?: string; highlightable?: boolean; title?: string; name?: string; label?: string; description?: string; excerpt?: string;
  page?: { ref: string }; live?: { evidence: string }; plans?: unknown };
type Result = { items?: Item[]; controls?: Item[]; proposal?: string; evidence?: string; ref?: string; verifiedPlan?: string;
  steps?: { instruction: string }[]; instruction?: string; step?: number; total?: number; active?: boolean };
export function geoTool(name: string, args: object = {}) {
  return { id: randomUUID(), name, arguments: args };
}
export function geoTurn(lines: { kind: string; text: string; evidence?: string[] }[] = [], calls: ReturnType<typeof geoTool>[] = [],
  decision?: ResponseDecision): AiAgentResult {
  const outcome = decision ?? (lines.some(line => line.kind === "clarification") ? { kind: "clarification" }
    : lines.some(line => line.kind === "fact" || line.kind === "live") ? { kind: "text_only", reason: "explanation" }
    : lines.some(line => line.kind === "greeting") ? { kind: "text_only", reason: "conversation" }
    : { kind: "guidance_unavailable", intent: "explain", reason: "no_verified_match" });
  return { text: calls.length ? "" : JSON.stringify({ lines, decision: outcome }), calls, provider: "mock", model: "geo-fixture",
    finishReason: calls.length ? "tool_calls" : "stop", usage: { promptTokens: 60, completionTokens: 20, totalTokens: 80 } };
}
export const fact = (text: string, evidence: string, kind = "fact") => ({ kind, text, evidence: [evidence] });
export const interactive = (type: Exclude<ActionReference["type"], "prepared">, target: string): ResponseDecision =>
  ({ kind: "interactive", intent: type === "highlight_element" ? "locate_element" : "guide_workflow", action: { type, target } });
export const limitation = (text: string) => ({ kind: "limitation", text });
export function geoTranscript(input: AiAgentInput) {
  const initial = input.messages[0];
  if (initial.role !== "user") throw new Error("Missing initial visitor message");
  const context = JSON.parse(initial.text) as { question: string; history: { question: string; message: string }[]; guidance: { active: boolean }; screen: { consent: boolean }; currentPage?: { name: string; controls: Item[] } };
  const results = input.messages.flatMap(message => message.role === "tools" ? message.results : []);
  return { ...context, get: (name: string) => results.findLast(({ call }) => call.name === name)?.result as Result | undefined };
}

export const scriptedGeoTurn: NonNullable<AiProvider["agentTurn"]> = async input => {
  const { question, history, get, guidance, currentPage } = geoTranscript(input);
  const has = (tool: string) => input.tools.some(item => item.name === tool);
  const calls = (name: string, args?: object) => geoTurn([], [geoTool(name, args)]);
  if (question === "Set Supplier search to Acme.") {
    const target = currentPage?.controls.find(item => item.label === "Supplier search");
    if (!target) return geoTurn([limitation("The fixture does not have the required control.")]);
    return { ...geoTurn([{ kind: "transition", text: "I can filter the suppliers." }]), text: JSON.stringify({
      kind: "execute", objective: question, offer: "I can filter the suppliers.",
      action: { type: "start_task", workflow: { autonomous: true, steps: [{ element: target.ref }] } },
    }) };
  }
  if (question === "Set Invoice search to Acme, open Billing results, set Result search to Summary.") {
    const plan = get("plan_workflow");
    if (plan?.verifiedPlan) return geoTurn([{ kind: "transition", text: "I can run the approved operations." }], [], { ...interactive("start_task", plan.verifiedPlan), mode: "execute" } as ResponseDecision);
    if (plan) return geoTurn([limitation("The fixture did not produce a verified plan.")]);
    const result = get("search_interface")?.items?.find(item => item.label === "Result search");
    if (!result) return calls("search_interface", { query: "Result search", kind: "element" });
    const search = currentPage?.controls.find(item => item.label === "Invoice search");
    const billing = currentPage?.controls.find(item => item.label === "Billing results");
    return search && billing ? calls("plan_workflow", { autonomous: true, steps: [
      { element: search.ref }, { element: billing.ref }, { element: result.ref },
    ] }) : geoTurn([limitation("The fixture does not have the required controls.")]);
  }
  if (["Run the authorized invoice fixture", "Run and confirm the authorized invoice fixture", "Run and confirm the cross-page authorized invoice fixture"].includes(question)) {
    const plan = get("plan_workflow");
    if (plan?.verifiedPlan) return geoTurn([{ kind: "transition", text: "I can run the approved invoice steps." }], [], interactive("start_task", plan.verifiedPlan));
    if (plan) return geoTurn([limitation("The fixture did not produce a verified plan.")]);
    const workflow = get("search_skills")?.items?.find(item => item.name === "Invoice browser fixture");
    const controls = input.messages.flatMap(message => message.role === "tools" ? message.results : [])
      .filter(({ call }) => call.name === "search_interface").flatMap(({ result }) => (result as Result).items ?? []);
    const handoff = controls.find(item => item.label === "Save invoice");
    const crossPage = question.includes("cross-page");
    const resultSearch = controls.find(item => item.label === "Result search");
    if (!workflow || !handoff || crossPage && !resultSearch) return geoTurn([], [
      ...(!workflow ? [geoTool("search_skills", { query: "Invoice browser fixture" })] : []),
      ...(!handoff ? [geoTool("search_interface", { query: "Save invoice", kind: "element" })] : []),
      ...(crossPage && !resultSearch ? [geoTool("search_interface", { query: "Result search", kind: "element" })] : []),
    ]);
    const control = (name: string) => currentPage?.controls.find(item => item.label === name)?.ref;
    const [filter, status, search, billing] = ["Invoice filter", "Outstanding", "Invoice search", "Billing results"].map(control);
    return filter && status && search && billing ? calls("plan_workflow", { skill: workflow.ref, steps: [
      { element: filter, reveal: status }, { element: status }, { element: search, ...(question.includes("confirm") && { confirmValue: true }) }, { element: billing }, ...(crossPage && resultSearch ? [{ element: resultSearch.ref }] : []), { element: handoff.ref },
    ] }) : geoTurn([limitation("The fixture does not have the required controls.")]);
  }

  if (question.includes("slow") && !get("search_knowledge")) await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(input.signal.reason); };
    const timer = setTimeout(() => { input.signal.removeEventListener("abort", abort); resolve(); }, 3000);
    input.signal.addEventListener("abort", abort, { once: true });
  });

  if (guidance.active && /step|progress|status|continue|cancel|^what.s next/i.test(question)) {
    const cancel = /cancel/i.test(question);
    const tool = cancel ? "cancel_guidance" : "get_task_progress";
    const task = get(tool);
    if (!task) return calls(tool);
    if (task.evidence) {
      const progress = fact(task.instruction && /what.s next|continue/i.test(question) ? task.instruction
        : `You’re on step ${task.step}${task.total ? ` of ${task.total}` : ""} in the walkthrough.`, task.evidence, "live");
      return geoTurn(cancel ? [progress, { kind: "transition", text: "Choose Cancel walkthrough to end the active walkthrough." }]
        : [progress], [], { kind: "continuation" });
    }
  }
  if (question === "Go to automation and select the task completion trigger") {
    const plan = get("plan_workflow");
    if (plan?.verifiedPlan) return geoTurn([{ kind: "transition", text: "I can guide you through these pages." }], [], interactive("start_task", plan.verifiedPlan));
    const found = input.messages.flatMap(message => message.role === "tools" ? message.results : [])
      .filter(({ call }) => call.name === "search_interface").flatMap(({ result }) => (result as Result).items ?? []);
    const first = currentPage?.controls.find(item => item.label === "Workspace settings");
    const second = found.find(item => item.label === "Automation");
    const third = found.find(item => item.label === "Select a trigger");
    const fourth = found.find(item => item.label === "Task completed");
    if (!found.length) return geoTurn([], ["Automation", "Select a trigger", "Task completed"].map(query => geoTool("search_interface", { query, kind: "element" })));
    if (first && second && third && fourth) return calls("plan_workflow", { steps: [{ element: first.ref }, { element: second.ref },
      { element: third.ref, reveal: fourth.ref }, { element: fourth.ref, selected: true }] });
    return geoTurn([limitation("I couldn’t verify the route and next controls.")]);
  }
  if (["Where is the Export button?", "Where can I download a report?"].includes(question)) {
    const target = currentPage?.controls.find(item => item.label === "Export report");
    if (target?.highlightable) return geoTurn([{ kind: "transition", text: "I can show you the control." }], [],
      { kind: "interactive", intent: "locate_element", action: { type: "start_task", target: target.ref, ...(target.knowledgeEvidence && { knowledge: target.knowledgeEvidence }) } });
  }
  if (["Help me select a trigger for task completion", "Help me select a trigger for task completion with a planned workflow", "Guide me through configuring the task completion email"].includes(question)) {
    const initial = JSON.parse((input.messages[0] as { text: string }).text);
    const controls = currentPage?.controls ?? [];
    const selector = controls.find(item => item.label === "Select a trigger");
    const option = controls.find(item => item.label === "Task completed");
    const offer = (target: string, completion?: "selected") => geoTurn([{ kind: "transition", text: "I can guide you." }], [],
      { kind: "interactive", intent: "guide_workflow", action: { type: "start_task", target, ...(completion && { completion }), ...(controls.find(item => item.ref === target)?.knowledgeEvidence && { knowledge: controls.find(item => item.ref === target)!.knowledgeEvidence }), ...(!completion && controls.find(item => item.ref === target)?.nextCandidates?.find(item => item.label === "Task completed") && { next: controls.find(item => item.ref === target)!.nextCandidates!.find(item => item.label === "Task completed")!.ref, nextCompletion: "selected" as const }) } });
    if (initial.continuation && option?.live) return offer(option.ref, "selected");
    if (question === "Help me select a trigger for task completion" && selector) return offer(selector.ref);
    const plan = get("plan_workflow");
    if (plan?.verifiedPlan) return offer(plan.verifiedPlan);
    if (selector && option) {
      const email = controls.find(item => item.label === "Configure email");
      const review = controls.find(item => item.label === "Review automation");
      const ready = controls.find(item => item.label === "Review ready");
      if (question.startsWith("Guide me through") && email && review && ready) return calls("plan_workflow", { steps: [
        { element: selector.ref, reveal: option.ref }, { element: option.ref, reveal: email.ref }, { element: email.ref, reveal: review.ref }, { element: review.ref, reveal: ready.ref },
      ] });
      return calls("plan_workflow", { steps: [{ element: selector.ref }, { element: option.ref, selected: true }] });
    }
    return geoTurn([limitation("I couldn’t verify the next step.")]);
  }
  if (question === "Show me Export report") {
    const target = currentPage?.controls.find(item => item.label === "Export report");
    if (target?.highlightable) return geoTurn([{ kind: "transition", text: "I can show you the control." }], [], interactive("highlight_element", target.ref));
    return geoTurn([limitation("I couldn’t verify that control.")]);
  }
  if (question === "Guide me through the project filter and Archived option") {
    const planned = get("plan_workflow");
    if (planned?.verifiedPlan) return geoTurn([{ kind: "transition", text: "I can guide you through these controls." }], [], interactive("start_task", planned.verifiedPlan));
    const controls = currentPage?.controls ?? [];
    const first = controls.find(item => item.label === "Project filter");
    const second = controls.find(item => item.label === "Archived");
    if (first && second) return calls("plan_workflow", { steps: [{ element: first.ref, reveal: second.ref }, { element: second.ref }] });
  }
  if (/filter open|dialog.*open/i.test(question)) {
    const result = get("get_screen_context");
    if (!result) return calls("get_screen_context");
    const current = result.controls?.[0]?.live;
    return geoTurn(current ? [fact("“Project filter” appears open.", current.evidence, "live")]
      : [limitation("I can’t verify its current state.")]);
  }
  if (/locate Project filter|where.*project filter|show me where create project|where.*assign variant/i.test(question)) {
    const label = /assign variant/i.test(question) ? "Assign variant" : /create project/i.test(question) ? "Create project" : "Project filter";
    const matches = (item: Item) => item.label === label && (label !== "Assign variant" || item.parent === "Smart onboarding");
    const seeded = currentPage?.controls.find(matches);
    const result = get("search_interface");
    if (!seeded && !result) return calls("search_interface", { query: label, kind: "element" });
    const item = seeded ?? result?.items?.find(matches);
    if (!item?.highlightable) return geoTurn([limitation("I couldn’t verify that specific control in the approved interface for this page.")]);
    const text = item.parent ? `Look for “${label}” under “${item.parent}”.` : `Look for ${label} on ${currentPage?.name}.`;
    return geoTurn([fact(text, item.evidence)], [], interactive("highlight_element", item.ref));
  }
  const route = /go to (Billing|Settings)|guide me to (Two-factor authentication)|where can i manage my subscription/i.exec(question);
  if (route) {
    const found = get("search_interface");
    if (!found) return calls("search_interface", { query: route[1] ?? route[2] ?? "Billing", kind: "page" });
    const destination = found.items?.[0]?.page?.ref;
    const planned = get("plan_navigation");
    if (!planned && destination) return calls("plan_navigation", { destination });
    if (planned?.evidence && planned.steps?.length) {
      return geoTurn(planned.steps.map(step => fact(step.instruction, planned.evidence!)), [],
        planned.verifiedPlan ? interactive("start_task", planned.verifiedPlan) : undefined);
    }
    return geoTurn([limitation("I couldn’t verify a route from here.")]);
  }

  const textOnly = /^where can i|^how to create project/i.test(question);
  const previousChoice = history.some(turn => turn.message.includes("Download an invoice"));
  const choseDownload = /second one|option 2|^2$/i.test(question) && previousChoice;
  const wantsGuide = /bill a customer|^create an invoice|^help me with billing/i.test(question) || choseDownload;
  const asksProcedure = /subscription settings|two-factor authentication/i.test(question);
  const search = choseDownload ? "download invoice" : asksProcedure ? (/subscription/i.test(question) ? "Subscription settings" : "two-factor authentication")
    : /receipt/i.test(question) ? "receipts" : /bicycle/i.test(question) ? "bicycle warranties" : /project/i.test(question) ? "Create project" : wantsGuide ? "Create an invoice Billing" : "invoice";
  const knowledge = get("search_knowledge");
  const skills = get("search_skills");
  if (!knowledge) return geoTurn([], [geoTool("search_knowledge", { query: search }), ...(has("search_skills") && wantsGuide
    ? [geoTool("search_skills", { query: search })] : [])]);
  const doc = knowledge.items?.[0];
  const guidancePlan = get("create_guidance_plan");
  if (doc) {
    if (asksProcedure && !textOnly && !guidancePlan) return calls("create_guidance_plan", { kind: "document", document: doc.ref });
    const text = /receipts/i.test(search) ? "Check your billing history for receipts."
      : /two-factor/i.test(search) ? "Select Security."
      : /subscription/i.test(search) ? "Open Workspace settings."
      : /project/i.test(search) ? "Choose Create project to open the setup form."
      : doc.excerpt?.includes("Open Billing to view") ? "Open Billing to view your invoices." : "Open Billing and choose New invoice.";
    return guidancePlan?.ref ? geoTurn([fact(guidancePlan.instruction ?? text, guidancePlan.evidence!),
      ...(guidancePlan.instruction !== text ? [fact(text, doc.evidence)] : [])], [],
      interactive("start_task", guidancePlan.ref)) : geoTurn([fact(text, doc.evidence)], [],
      textOnly ? { kind: "text_only", reason: "visitor_requested" } : undefined);
  }
  if (choseDownload && !skills?.items?.some(item => item.name?.includes("Download")))
    return geoTurn([limitation("That guide is no longer available.")]);
  const selected = choseDownload ? skills?.items?.find(item => item.name?.includes("Download")) : skills?.items?.find(item => item.name?.includes("Create"));
  if (skills?.items?.length && /^help me with billing/i.test(question)) {
    if (history.some(turn => turn.question === question)) return geoTurn([{ kind: "clarification", text: "Which specific action do you want to take?" }]);
    if (skills.items.length > 1) return geoTurn([{ kind: "clarification", text: "Do you want to Create an invoice or Download an invoice?" }]);
  }
  if (selected?.description) {
    return geoTurn([fact(selected.description, selected.evidence)], [], interactive("start_guide", selected.ref));
  }
  return geoTurn([limitation("I couldn’t find an answer in the available help content.")]);
};
