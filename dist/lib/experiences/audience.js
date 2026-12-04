import { and, eq } from "drizzle-orm";
import { segments } from "../../db/schema.js";
import { evaluateSegment } from "../segments/evaluator.js";
export function createExperienceAudienceMatcher(db, siteId, identityKey) {
    const membership = new Map();
    const memberOf = (segmentId) => {
        let result = membership.get(segmentId);
        if (!result) {
            result = (async () => {
                const [segment] = await db.select({ definition: segments.definition }).from(segments)
                    .where(and(eq(segments.id, segmentId), eq(segments.siteId, siteId))).limit(1);
                return segment ? (await evaluateSegment(db, siteId, segment.definition)).has(identityKey) : null;
            })();
            membership.set(segmentId, result);
        }
        return result;
    };
    return async (audience) => {
        if (audience.type === "all")
            return true;
        const conditions = audience.type === "segment" ? [{ segmentId: audience.segmentId, operator: "matches" }] : audience.conditions;
        const results = await Promise.all(conditions.map(async (condition) => {
            const member = await memberOf(condition.segmentId);
            return member !== null && (condition.operator === "matches" ? member : !member);
        }));
        return audience.type === "segment_rules" && audience.logic === "any" ? results.some(Boolean) : results.every(Boolean);
    };
}
export function matchesExperienceAudience(db, siteId, identityKey, audience) {
    return createExperienceAudienceMatcher(db, siteId, identityKey)(audience);
}
//# sourceMappingURL=audience.js.map