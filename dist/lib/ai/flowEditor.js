import { widgetCssContract } from "../themes/widgetPresentationCss.js";
import { widgetStyleDiagnostics } from "../themes/widgetPresentation.js";
import { widgetHooks } from "../themes/designSystem.js";
import { z } from "zod";
import { findBlock, findCell, listBlocks, onsiteDocumentFromBuilder, onsiteImageSourceIsSafe } from "../experiences/onsiteDocument.js";
import { isSourceAuthored } from "../experiences/sourceMarkup.js";
import { isChecklistDefinition, isGuideDefinition } from "../experiences/types.js";
import { EditorProposalValidationError, editorAiRequestSchema } from "./editor.js";
const stepId = z.string().min(1).max(64);
export const flowAiRequestSchema = editorAiRequestSchema.safeExtend({
    scope: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("widget") }).strict(),
        z.object({ kind: z.literal("step"), stepId }).strict(),
        z.object({ kind: z.literal("flow"), stepId }).strict(),
    ]),
    image: z.object({
        mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
        data: z.string().min(16).max(600_000).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    }).strict().optional(),
});
const designOperations = ["update_text", "update_block", "update_cell", "insert_block", "remove_cell", "duplicate_cell", "move_cell"];
function modelDocument(document) {
    return JSON.parse(JSON.stringify(document, (key, value) => key === "src" && typeof value === "string" && /^data:image\//i.test(value) ? "[existing inline image]" : value));
}
export function getFlowAiScope(definition, input) {
    const { scope } = input;
    const guide = isGuideDefinition(definition) ? definition : undefined;
    const checklist = isChecklistDefinition(definition);
    const survey = "survey" in definition ? definition.survey : undefined;
    if ("geoAgent" in definition || survey?.presentation === "structured")
        return;
    const steps = guide?.steps ?? survey?.steps;
    if (Boolean(steps) !== (scope.kind !== "widget"))
        return;
    const selectedId = scope.kind === "widget" ? undefined : scope.stepId;
    if (("guide" in input.context && input.context.guide.currentStepId !== selectedId)
        || ("steps" in input.context && input.context.currentStepId !== selectedId))
        return;
    const builders = new Map(steps?.map(step => [step.id, step.builder]) ?? [[undefined, "builder" in definition ? definition.builder : undefined]]);
    const documents = new Map([...builders].flatMap(([id, builder]) => {
        if (isSourceAuthored(builder))
            return [];
        const document = onsiteDocumentFromBuilder(builder);
        return document && (scope.kind === "flow" || selectedId === id) ? [[id, document]] : [];
    }));
    const current = documents.get(selectedId);
    if (!current || (scope.kind === "flow" && documents.size !== builders.size))
        return;
    const allowed = checklist ? ["update_cell", "update_checklist_style", "update_checklist_task"]
        : survey ? [...designOperations, "update_survey_step"] : designOperations;
    const context = { ...input.context, source: undefined };
    const currentDocument = "document" in context ? { document: current } : { currentDocument: current };
    const validationInput = { ...input, context: { ...context, ...currentDocument } };
    const { layer: _layer, ...widgetBehavior } = "content" in definition ? definition.behavior : {};
    const component = checklist ? "checklist" : guide ? "guide" : survey ? "survey" : input.context.experience.widgetType;
    const modelContext = {
        designContract: {
            css: widgetCssContract,
            hooks: component && component in widgetHooks ? widgetHooks[component] : undefined,
            cellSelector: '.movcues-widget [data-movcues-node-id="EXISTING_CELL_ID"]',
            blockSelector: '.movcues-widget [data-movcues-block-id="EXISTING_BLOCK_ID"]',
            example: ".movcues-widget{background:linear-gradient(145deg,#edf4ff,#eee7ff);box-shadow:0 14px 36px #26205c22}",
        },
        currentPresentations: [...documents.keys()].map(id => ({
            stepId: id, css: builders.get(id)?.projectData.widgetPresentation?.css,
        })),
        ...context,
        ...modelDocument(currentDocument),
        flowScope: scope.kind,
        ...("content" in definition ? { widgetSize: definition.design.size, widgetBehavior } : {}),
        ...(scope.kind === "flow" ? {
            stepDocuments: [...documents].map(([id, document]) => ({ stepId: id, document: modelDocument(document) })),
        } : {}),
    };
    if (JSON.stringify(modelContext).length > 150_000)
        return;
    return {
        allowed,
        modelContext,
        validationInput,
        targetIds: [...documents.keys()],
        validate(proposal) {
            const targets = new Set();
            for (const presentation of proposal.presentations ?? []) {
                const document = documents.get(presentation.stepId);
                if (!document || targets.has(presentation.stepId)) {
                    throw new EditorProposalValidationError("design_scope", ["Provide at most one presentation for each widget or step in the editing scope."]);
                }
                targets.add(presentation.stepId);
                const ids = new Set(listBlocks(document.root).map(block => block.id));
                const stack = [document.root];
                while (stack.length) {
                    const cell = stack.pop();
                    ids.add(cell.id);
                    stack.push(...(cell.children ?? []));
                }
                const issues = widgetStyleDiagnostics(presentation.css, ids);
                if (issues.length)
                    throw new EditorProposalValidationError("widget_presentation", issues.map(issue => [presentation.stepId, issue.code, issue.selector, issue.property, issue.message].filter(Boolean).join(" · ")));
            }
            for (const operation of proposal.operations) {
                if (!allowed.includes(operation.type))
                    throw new Error("Use the canvas design operations. Preserve existing actions, branching and targeting.");
                const id = "stepId" in operation ? operation.stepId : undefined;
                const document = documents.get(id);
                if (!document)
                    throw new Error("This proposal targets a widget or step outside the selected scope.");
                if ("cellId" in operation && !findCell(document, operation.cellId))
                    throw new Error("The cell does not exist in the selected composition.");
                if ("targetCellId" in operation && !findCell(document, operation.targetCellId))
                    throw new Error("The target cell does not exist in the selected composition.");
                if ("blockId" in operation && !findBlock(document, operation.blockId))
                    throw new Error("The block does not exist in the selected composition.");
                if (operation.type === "insert_block" && operation.src !== undefined
                    && (operation.blockType !== "image" || !onsiteImageSourceIsSafe(operation.src)))
                    throw new Error("Use a safe image URL with an image block.");
            }
        },
    };
}
//# sourceMappingURL=flowEditor.js.map