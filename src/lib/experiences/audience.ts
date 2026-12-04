import { and, eq } from "drizzle-orm";
import type { DbExecutor } from "../../db/client.js";
import { segments } from "../../db/schema.js";
import { evaluateSegment } from "../segments/evaluator.js";
import type { SegmentDefinition } from "../segments/types.js";
import type { ExperienceTargeting } from "./types.js";

type Audience = ExperienceTargeting["audience"];

export function createExperienceAudienceMatcher(db: DbExecutor, siteId: string, identityKey: string) {
  const membership = new Map<string, Promise<boolean | null>>();
  const memberOf = (segmentId: string) => {
    let result = membership.get(segmentId);
    if (!result) {
      result = (async () => {
        const [segment] = await db.select({ definition: segments.definition }).from(segments)
          .where(and(eq(segments.id, segmentId), eq(segments.siteId, siteId))).limit(1);
        return segment ? (await evaluateSegment(db, siteId, segment.definition as SegmentDefinition)).has(identityKey) : null;
      })();
      membership.set(segmentId, result);
    }
    return result;
  };

  return async (audience: Audience): Promise<boolean> => {
    if (audience.type === "all") return true;
    const conditions = audience.type === "segment" ? [{ segmentId: audience.segmentId, operator: "matches" as const }] : audience.conditions;
    const results = await Promise.all(conditions.map(async condition => {
      const member = await memberOf(condition.segmentId);
      return member !== null && (condition.operator === "matches" ? member : !member);
    }));
    return audience.type === "segment_rules" && audience.logic === "any" ? results.some(Boolean) : results.every(Boolean);
  };
}

export function matchesExperienceAudience(db: DbExecutor, siteId: string, identityKey: string, audience: Audience): Promise<boolean> {
  return createExperienceAudienceMatcher(db, siteId, identityKey)(audience);
}
