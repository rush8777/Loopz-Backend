import { applyOnsiteDocument, duplicateDocument, listBlocks, onsiteDocumentFromBuilder, onsiteId, type OnsiteDocument } from "./onsiteDocument.js";
import { isSourceAuthored } from "./sourceMarkup.js";
import type { VisualThemeState } from "../themes/types.js";
import type { ChecklistExperienceDefinition, ExperienceContent, ExperienceDefinition, ExperienceSize, GuideStep, GuideStepPattern, SurveyQuestion, WidgetBuilderState, WidgetType } from "./types.js";

type ReusableVisual = { overrides: VisualThemeState["overrides"]; size?: ExperienceSize };
type SurveyCopy = Pick<ExperienceContent, "heading" | "body">;
type TaskCopy = { title: string; description?: string };
type ChecklistCopy = Pick<ChecklistExperienceDefinition, "title" | "description" | "completionMessage"> & { items: TaskCopy[] };

export type ExperienceLayout = (
  | { kind: "guide"; steps: Array<{ pattern: GuideStepPattern; document: OnsiteDocument; label?: string }> }
  | { kind: "checklist"; document: OnsiteDocument; items: string[]; copy?: ChecklistCopy }
  | { kind: "survey"; structured: true; questions: SurveyQuestion[][]; copy?: SurveyCopy[] }
  | { kind: "survey"; steps: Array<{ document: OnsiteDocument; questions: SurveyQuestion[] }> }
  | { kind: "widget"; widgetType: WidgetType; document: OnsiteDocument }
) & { visual?: ReusableVisual };

function cleanDocument(builder: WidgetBuilderState | undefined, guide = false, retainCopy = false): OnsiteDocument {
  const original = onsiteDocumentFromBuilder(builder);
  if (!original || isSourceAuthored(builder)) throw new Error("Only structured on-site designs can be saved as templates.");
  const document = duplicateDocument(original);
  for (const block of listBlocks(document.root)) {
    if (!retainCopy && block.type === "heading") block.html = "Add a heading";
    if (!retainCopy && block.type === "text") block.html = "Add a short description.";
    if (block.type === "button") {
      if (!retainCopy) block.label = guide ? "Next" : "Continue";
      const safeGuideAction = guide && retainCopy && ["dismiss", "next_step", "previous_step"].includes(block.action.type);
      if (!safeGuideAction) block.action = { id: block.action.id, type: guide ? "next_step" : "dismiss" };
    }
    if (!retainCopy && block.type === "image") { block.src = ""; block.alt = ""; }
    if (!retainCopy && block.type === "checklist_text") delete block.text;
  }
  return document;
}

function remapQuestions(document: OnsiteDocument | undefined, questions: SurveyQuestion[], retainCopy = false): SurveyQuestion[] {
  const ids = new Map<string, string>();
  const result = questions.map((question, index) => {
    const id = onsiteId("question");
    ids.set(question.id, id);
    if (retainCopy) {
      const copy = structuredClone(question);
      copy.id = id;
      if ("options" in copy) copy.options.forEach(option => { option.id = onsiteId("option"); });
      return copy;
    }
    const base = { id, label: `Question ${index + 1}`, required: false };
    switch (question.type) {
      case "single_choice":
      case "multiple_choice":
        return { ...base, type: question.type, options: question.options.map((_, index) => ({ id: onsiteId("option"), label: `Option ${index + 1}` })) };
      case "rating": return { ...base, type: question.type, min: question.min, max: question.max };
      case "nps": return { ...base, type: question.type };
      case "short_text":
      case "long_text": return { ...base, type: question.type };
    }
  });
  for (const block of document ? listBlocks(document.root) : []) if (block.type === "question") {
    const id = ids.get(block.questionId);
    if (!id) throw new Error("Unknown template question");
    block.questionId = id;
  }
  return result;
}

function remapItems(document: OnsiteDocument, items: string[]): string[] {
  const ids = new Map(items.map(id => [id, onsiteId("item")]));
  for (const block of listBlocks(document.root)) if (block.type === "checklist_task") {
    const id = ids.get(block.itemId);
    if (!id) throw new Error("Unknown template task");
    block.itemId = id;
  }
  return [...ids.values()];
}

export function captureExperienceLayout(
  definition: ExperienceDefinition, widgetType: WidgetType | null,
  { retainCopy = false, stepId }: { retainCopy?: boolean; stepId?: string } = {},
): ExperienceLayout {
  if ("geoAgent" in definition) throw new Error("Geo Agent layouts are configured separately.");
  const visual = retainCopy ? { overrides: definition.visualTheme?.overrides ?? {}, size: definition.design?.size } : undefined;
  const design = visual ? { visual } : {};
  if ("steps" in definition) {
    if (stepId) {
      const step = definition.steps.find(step => step.id === stepId);
      if (!step) throw new Error("The selected guide step no longer exists.");
      return { kind: "widget", widgetType: step.pattern ?? "anchored_card", document: cleanDocument(step.builder, false, retainCopy),
        ...(visual && { visual: { ...visual, size: step.size } }) };
    }
    return { ...design, kind: "guide", steps: definition.steps.map(step => ({
      pattern: step.pattern ?? "anchored_card", document: cleanDocument(step.builder, true, retainCopy),
      ...(retainCopy && step.label ? { label: step.label } : {}),
    })) };
  }
  if ("items" in definition) {
    if (stepId) throw new Error("Checklists do not have steps.");
    const document = cleanDocument(definition.builder, false, retainCopy);
    return { ...design, kind: "checklist", document, items: remapItems(document, definition.items.map(item => item.id)),
      ...(retainCopy && { copy: { title: definition.title, description: definition.description, completionMessage: structuredClone(definition.completionMessage),
        items: definition.items.map(({ title, description }) => ({ title, description })) } }) };
  }
  if (definition.survey) {
    const steps = stepId ? definition.survey.steps.filter(step => step.id === stepId) : definition.survey.steps;
    if (!steps.length) throw new Error("The selected survey step no longer exists.");
    if (definition.survey.presentation === "structured") {
      return { ...design, kind: "survey", structured: true, questions: steps.map(step => remapQuestions(undefined, step.questions, retainCopy)),
        ...(retainCopy && { copy: steps.map(step => structuredClone(step.content)) }) };
    }
    return { ...design, kind: "survey", steps: steps.map(step => {
      const document = cleanDocument(step.builder, false, retainCopy);
      return { document, questions: remapQuestions(document, step.questions, retainCopy) };
    }) };
  }
  if (stepId || !widgetType) throw new Error("The experience format is missing.");
  return { ...design, kind: "widget", widgetType, document: cleanDocument(definition.builder, false, retainCopy) };
}

const emptyBuilder = (): WidgetBuilderState => ({ version: 1, projectData: {}, html: "", css: "" });

export function applyExperienceLayout(definition: ExperienceDefinition, layout: ExperienceLayout): void {
  if (layout.kind === "guide" && "steps" in definition) {
    definition.steps = layout.steps.map(({ pattern, document, label }, index, steps): GuideStep => {
      const builder = emptyBuilder();
      const copy = duplicateDocument(document);
      if (index === steps.length - 1) for (const block of listBlocks(copy.root)) if (block.type === "button") {
        if (!layout.visual) block.label = "Finish";
        if (block.action.type === "next_step") block.action = { id: block.action.id, type: "dismiss" };
      }
      const { content } = applyOnsiteDocument(builder, copy, pattern);
      return { id: onsiteId("step"), pattern, ...(label && { label }), content, builder, advance: { type: "button" }, behavior: { dismissible: true } };
    });
  } else if (layout.kind === "checklist" && "items" in definition) {
    const document = duplicateDocument(layout.document);
    if (layout.copy) {
      definition.title = layout.copy.title;
      definition.description = layout.copy.description;
      definition.completionMessage = structuredClone(layout.copy.completionMessage);
    }
    definition.items = remapItems(document, layout.items).map((id, index) => ({
      id, title: layout.copy?.items[index]?.title ?? `Task ${index + 1}`, description: layout.copy?.items[index]?.description, action: { type: "none" }, completion: { type: "item_clicked" },
    }));
    definition.builder = emptyBuilder();
    applyOnsiteDocument(definition.builder, document, "checklist", undefined, definition);
  } else if (layout.kind === "survey" && "content" in definition && definition.survey) {
    const { submitLabel } = definition.survey;
    if ("structured" in layout) {
      definition.survey.steps = layout.questions.map((questions, index) => ({
        id: onsiteId("step"), content: layout.copy?.[index] ?? { heading: `Step ${index + 1}`, body: "" },
        questions: remapQuestions(undefined, questions, Boolean(layout.visual)),
      }));
      definition.survey.showProgress = layout.questions.length > 1;
      return;
    }
    delete definition.survey.presentation;
    definition.survey.steps = layout.steps.map(step => {
      const document = duplicateDocument(step.document);
      const questions = remapQuestions(document, step.questions, Boolean(layout.visual));
      const builder = emptyBuilder();
      const { content } = applyOnsiteDocument(builder, document, "survey", { questions, submitLabel });
      return { id: onsiteId("step"), content, questions, builder };
    });
    definition.content = { ...definition.survey.steps[0].content };
  } else if (layout.kind === "widget" && "content" in definition) {
    definition.builder = emptyBuilder();
    definition.content = applyOnsiteDocument(definition.builder, duplicateDocument(layout.document), layout.widgetType).content;
  } else {
    throw new Error("This template cannot be used with this experience type.");
  }
}
