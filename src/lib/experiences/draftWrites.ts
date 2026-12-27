import { parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";
import { and, eq, inArray } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../../db/client.js";
import { agentSkills, experiences, experienceVersions, guideCaptureCheckpoints, knowledgeSources, segments, sites } from "../../db/schema.js";
import type { ExperienceDefinition, ExperienceKind, GeoAgentDefinition, WidgetType } from "./types.js";
import { isChecklistDefinition } from "./types.js";
import { onsiteProjectionIsConsistent } from "./builderContentContract.js";
import { rawOnsiteDocument, validateCompiledOnsiteBuilder } from "./onsiteDocument.js";
import { defaultThemeLayoutKey, widgetStyleSchema } from "../themes/widgetPresentation.js";
import { definitionSchemaFor, widgetDefinitionSchema } from "./validation.js";
import { widgetSizeIsValid } from "./widgetSizing.js";
import { assertSubscriptionActive, createEntitlementService } from "../entitlements/service.js";
import { requiredExperienceFeatures } from "../entitlements/experienceFeatures.js";
import { runEntitlementTransaction } from "../../db/transaction.js";

function siteOrigin(domain: string | null): string | null { try { return domain ? new URL(/^https?:\/\//i.test(domain) ? domain : `https://${domain}`).origin : null; } catch { return null; } }
export const ONSITE_WIDGET_TYPES = new Set<WidgetType>(["anchored_card", "toast", "cursor_follow", "modal", "slideout", "hotspot", "banner", "survey"]);
export function onsiteCompatible(kind: ExperienceKind, widgetType: WidgetType | null): boolean { return kind === "checklist" || kind === "guide" || (kind === "widget" && !!widgetType && ONSITE_WIDGET_TYPES.has(widgetType)); }
export class DraftWriteError extends Error { constructor(readonly status: number, message: string) { super(message); } }
export async function validateReferences(db: Db, siteId: string, definition: ExperienceDefinition, publishing = false): Promise<string | null> {
  for (const rule of definition.targeting.pageRules) {
    if (!rule.value.trim()) return "invalid_page_targeting";
  }
  if (definition.targeting.pageRules.length > 0 && !definition.targeting.pageRules.some((rule) => rule.kind === "include")) return "invalid_page_targeting";
  const audience = definition.targeting.audience;
  const segmentIds = audience.type === "segment" ? [audience.segmentId] : audience.type === "segment_rules" ? audience.conditions.map(condition => condition.segmentId) : [];
  if (isChecklistDefinition(definition)) for (const item of definition.items) if (item.completion.type === "segment") segmentIds.push(item.completion.segmentId);
  for (const segmentId of new Set(segmentIds)) { const [segment] = await db.select().from(segments).where(eq(segments.id, segmentId)).limit(1); if (!segment || (segment && segment.siteId !== siteId)) return "invalid_segment"; }
  if ("geoAgent" in definition) {
    const { sourceIds, skillIds, enabled, showLauncher, identityPublicKey } = definition.geoAgent;
    if (publishing && enabled && showLauncher && audience.type !== "all" && !identityPublicKey) return "geo_agent_verified_identity_required";
    if (skillIds?.length) {
      const available = await db.select({ id: agentSkills.id }).from(agentSkills)
        .where(and(eq(agentSkills.siteId, siteId), inArray(agentSkills.id, skillIds)));
      if (available.length !== skillIds.length) return "invalid_geo_agent_skills";
    }
    if (sourceIds.length) {
      const rows = await db.select({ id: knowledgeSources.id }).from(knowledgeSources).where(and(
        eq(knowledgeSources.siteId, siteId), inArray(knowledgeSources.id, sourceIds),
        publishing && enabled ? eq(knowledgeSources.enabled, true) : undefined,
        publishing && enabled ? eq(knowledgeSources.visibility, "public") : undefined,
      ));
      if (rows.length !== sourceIds.length) return "invalid_geo_agent_sources";
    }
  }
  if (isChecklistDefinition(definition)) {
    const [site] = await db.select().from(sites).where(eq(sites.id, siteId)).limit(1); const origin = siteOrigin(site?.domain ?? null);
    for (const item of definition.items) if (item.action.type === "navigate" && /^https?:\/\//i.test(item.action.url) && (!origin || new URL(item.action.url).origin !== origin)) return "navigate_url_outside_site_domain";
    const completionGuideIds = new Set(definition.items.filter(item => item.completion.type === "guide_completed").map(item => (item.completion as { type: "guide_completed"; experienceId: string }).experienceId));
    const launchGuideIds = new Set(definition.items.filter(item => item.action.type === "launch_guide").map(item => (item.action as { type: "launch_guide"; experienceId: string }).experienceId));
    for (const guideId of new Set([...completionGuideIds, ...launchGuideIds])) {
      const [guide] = await db.select().from(experiences).where(eq(experiences.id, guideId)).limit(1);
      if (!guide || (guide && (guide.siteId !== siteId || guide.kind !== "guide"))) return "invalid_guide";
      if (publishing && guide && launchGuideIds.has(guideId) && (guide.status !== "published" || !guide.publishedVersionId)) return "guide_unavailable";
    }
  }
  return null;
}

async function setGuidanceCursor(db: Db, siteId: string, definition: GeoAgentDefinition, previous: ExperienceDefinition) {
  // Resolve an appearance snapshot from the site’s own saved widget version.
  delete definition.guidanceCursor;
  const selection = definition.geoAgent.guidancePresentation;
  if (!selection?.cursorVersionId) return;
  const selectedBefore = "geoAgent" in previous ? previous.geoAgent.guidancePresentation : undefined;
  if ("geoAgent" in previous && selectedBefore?.cursorVersionId === selection.cursorVersionId &&
    selectedBefore.cursorVersionRevision === selection.cursorVersionRevision && previous.guidanceCursor) {
    definition.guidanceCursor = previous.guidanceCursor;
    return;
  }
  const [source] = await db.select({
    definition: experienceVersions.definition, state: experienceVersions.state, revision: experienceVersions.revision,
  }).from(experienceVersions)
    .innerJoin(experiences, eq(experiences.id, experienceVersions.experienceId))
    .where(and(eq(experiences.siteId, siteId), eq(experiences.kind, "widget"), eq(experiences.widgetType, "cursor_follow"),
      eq(experienceVersions.id, selection.cursorVersionId))).limit(1);
  if (!source || (source.state !== "draft" && source.state !== "published")) {
    throw new DraftWriteError(400, "invalid_geo_guidance_cursor");
  }
  if ((source.state === "draft" || selection.cursorVersionRevision !== undefined) && source.revision !== selection.cursorVersionRevision) {
    throw new DraftWriteError(409, "geo_guidance_cursor_changed");
  }
  const parsed = widgetDefinitionSchema.safeParse(source.definition);
  if (!parsed.success) throw new DraftWriteError(400, "invalid_geo_guidance_layout");
  const { design, behavior, builder } = parsed.data;
  const snapshot: NonNullable<GeoAgentDefinition["guidanceCursor"]> = { design, cursorOffset: behavior.cursorOffset };
  if (builder) {
    // A guidance appearance never delivers the widget's actions, copy, or
    // editable document. Keep its authored visual structure and scoped CSS.
    const fragment = parseFragment(builder.html);
    const scrub = (node: DefaultTreeAdapterMap["node"]): void => {
      if ("value" in node) node.value = "";
      if ("attrs" in node) node.attrs = node.attrs.filter(attr => !["href", "target", "rel", "title", "aria-label", "alt"].includes(attr.name));
      if ("childNodes" in node) node.childNodes.forEach(scrub);
    };
    scrub(fragment);
    const sourceSurface = (builder.projectData.movcues as { authoringSurface?: unknown } | undefined)?.authoringSurface === "source";
    const defaultStyle = defaultThemeLayoutKey("", builder.css);
    const compatible = builder.projectData.defaultThemeStyle === defaultStyle ||
      builder.projectData.defaultThemeLayout === defaultThemeLayoutKey(builder.html, builder.css);
    const presentation = widgetStyleSchema.safeParse(builder.projectData.widgetPresentation);
    snapshot.builder = { version: 1, html: serialize(fragment), css: builder.css, projectData: {
      ...(presentation.success && { widgetPresentation: presentation.data }),
      ...(sourceSurface && { movcues: { authoringSurface: "source" } }),
      ...(compatible && { defaultThemeStyle: defaultStyle }),
    } };
  }
  definition.guidanceCursor = snapshot;
}

export async function assertNewDefinitionFeatures(db: Parameters<typeof createEntitlementService>[0], orgId: string, previous: ExperienceDefinition | null, next: ExperienceDefinition) {
  const previousFeatures = previous ? requiredExperienceFeatures(previous) : new Set();
  const service = createEntitlementService(db);
  for (const feature of requiredExperienceFeatures(next)) if (!previousFeatures.has(feature)) await service.assertFeature({ orgId }, feature);
}


/** One write policy for dashboard and authenticated SDK sessions. */
export async function saveExperienceDraft(db: Db, site: typeof sites.$inferSelect, experience: typeof experiences.$inferSelect, draft: typeof experienceVersions.$inferSelect, candidate: unknown, revision: number | undefined, capture?: { sessionId: string; checkpointRevision: number }) {
  if (experience.siteId !== site.id) throw new DraftWriteError(403, "site_mismatch");
  if (draft.revision !== revision) throw new DraftWriteError(409, "draft_conflict");
  if (experience.builderMode === "onsite" && !onsiteCompatible(experience.kind as ExperienceKind, experience.widgetType as WidgetType | null)) throw new DraftWriteError(400, "onsite_builder_unsupported");
  const result = definitionSchemaFor(experience.kind as ExperienceKind, experience.widgetType).safeParse(candidate);
  if (!result.success) throw new DraftWriteError(400, "invalid_definition");
  const definition = result.data as ExperienceDefinition;
  const previous = draft.definition as ExperienceDefinition;
  const structuredSurvey = "survey" in definition && definition.survey?.presentation === "structured";
  const previousStructuredSurvey = "survey" in previous && previous.survey?.presentation === "structured";
  if (structuredSurvey !== previousStructuredSurvey) throw new DraftWriteError(409, "survey_presentation_locked");
  if (experience.builderMode === "onsite" && isChecklistDefinition(definition)) {
    if (rawOnsiteDocument(definition.builder) === undefined || validateCompiledOnsiteBuilder(definition.builder,{heading:definition.title,body:definition.description??""},"checklist",false,undefined,definition).length) throw new DraftWriteError(400,"inconsistent_onsite_content");
  }
  if (experience.builderMode === "onsite" && !isChecklistDefinition(definition) && !("geoAgent" in definition) && !structuredSurvey) {
    const survey = "survey" in definition ? definition.survey : undefined;
    const parts = "steps" in definition ? definition.steps : survey?.steps ?? [definition];
    if (parts.some(part => !part.builder || (rawOnsiteDocument(part.builder) !== undefined
      ? validateCompiledOnsiteBuilder(part.builder, part.content, "pattern" in part ? part.pattern ?? "anchored_card" : experience.widgetType as WidgetType, "pattern" in part, survey && "questions" in part ? { questions: part.questions, submitLabel: survey.submitLabel } : undefined).length > 0
      : !onsiteProjectionIsConsistent(part.builder.html, part.content)))) throw new DraftWriteError(400, "inconsistent_onsite_content");
  }
  if (experience.kind === "widget" && experience.widgetType && experience.widgetType !== "geo_agent" && !widgetSizeIsValid(experience.widgetType as WidgetType, definition)) throw new DraftWriteError(400, "invalid_widget_size");
  return runEntitlementTransaction(db, async tx => {
    await assertSubscriptionActive(tx, site.orgId);
    const referenceError = await validateReferences(tx as unknown as Db, site.id, definition);
    if (referenceError) throw new DraftWriteError(400, referenceError);
    if ("geoAgent" in definition) await setGuidanceCursor(tx as unknown as Db, site.id, definition, previous);
    await assertNewDefinitionFeatures(tx, site.orgId, draft.definition as ExperienceDefinition, definition);
    if (isDeepStrictEqual(draft.definition, definition)) return draft;
    const [saved] = await tx.update(experienceVersions).set({ definition, revision: draft.revision + 1 })
      .where(and(eq(experienceVersions.id, draft.id), eq(experienceVersions.state, "draft"), eq(experienceVersions.revision, draft.revision))).returning();
    if (!saved) throw new DraftWriteError(409, "draft_conflict");
    if (capture) {
      const [removed] = await tx.delete(guideCaptureCheckpoints).where(and(
        eq(guideCaptureCheckpoints.experienceId, experience.id),
        eq(guideCaptureCheckpoints.editorSessionId, capture.sessionId),
        eq(guideCaptureCheckpoints.revision, capture.checkpointRevision),
        eq(guideCaptureCheckpoints.recordingPurpose, "guide"),
      )).returning({ experienceId: guideCaptureCheckpoints.experienceId });
      if (!removed) throw new DraftWriteError(409, "capture_conflict");
    }
    await tx.update(experiences).set({ updatedAt: new Date() }).where(eq(experiences.id, experience.id));
    return saved;
  });
}
