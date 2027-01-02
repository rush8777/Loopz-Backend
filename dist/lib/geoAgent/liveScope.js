import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { interfacePages } from "../../db/schema.js";
import { matchInterfaceRoute } from "../interfaceKnowledge/contracts.js";
import { sameInterfaceEnvironment } from "../interfaceKnowledge/pageUrl.js";
import { loadExecutionPolicy, policyOperation } from "./executionPolicy.js";
import { allowedPrefix, settingsFor, canLiveAct, liveRisk } from "./liveExecution.js";
function uuid(input) {
    const hex = createHash("sha256").update(input).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export async function liveScope(db, scope, url, verified) {
    const route = url.pathname.replace(/\/$/, "") || "/";
    if (url.search || url.hash)
        return;
    const policy = await loadExecutionPolicy(db, scope.orgId, scope.siteId);
    const config = settingsFor(policy, scope.siteId, route);
    if (!config || !policy)
        return;
    const rows = await db.select({ id: interfacePages.id, route: interfacePages.route, launchUrl: interfacePages.launchUrl }).from(interfacePages).where(and(eq(interfacePages.orgId, scope.orgId), eq(interfacePages.siteId, scope.siteId))).limit(251);
    if (rows.length > 250)
        return; // don't overlook restrictions in an incomplete catalog
    const matches = rows.filter(page => sameInterfaceEnvironment(page.launchUrl, url) && matchInterfaceRoute(page.route, route));
    if (matches.length > 1)
        return;
    const registry = matches[0] ? await db.query.interfacePages.findFirst({ where: and(eq(interfacePages.orgId, scope.orgId), eq(interfacePages.siteId, scope.siteId), eq(interfacePages.id, matches[0].id)) }) : undefined;
    if (matches.length && !registry)
        return;
    if (registry && (!registry.enabled || registry.archived || (registry.active?.audience ?? registry.draft.audience) === "verified" && !verified || registry.active && !registry.active.liveEnabled))
        return;
    const denied = policy.policy.denied.some(rule => (!rule.siteId || rule.siteId === scope.siteId) && (!rule.routePrefix || allowedPrefix(route, rule.routePrefix)) && (!rule.pageId || rule.pageId === registry?.id) && !rule.controlId);
    if (denied)
        return;
    const override = policy.policy.pages?.find(page => page.siteId === scope.siteId && page.pageId === registry?.id);
    return { id: registry?.id ?? uuid(scope.siteId + "\0" + route), route, revision: uuid(JSON.stringify([scope.siteId, route, policy.revision, registry?.revision, registry?.updatedAt])),
        policy, config: { ...config, low: config.low && override?.navigation !== false, moderate: config.moderate && override?.inputs !== false }, registry };
}
export function targetPermitted(scope, siteId, target, action, goal, answers) {
    if (!canLiveAct(scope.config, scope.route, target, action, goal, answers))
        return false;
    const registry = scope.registry;
    const catalog = registry?.active?.elements ?? [];
    const matching = catalog.filter(item => item.selectors.some(s => target.selectors.includes(s)) || item.role === target.role && item.label.toLowerCase() === target.label.toLowerCase());
    const rules = scope.policy.policy.denied.filter(rule => (!rule.siteId || rule.siteId === siteId) && (!rule.pageId || rule.pageId === registry?.id) && (!rule.routePrefix || allowedPrefix(scope.route, rule.routePrefix)));
    // Exclusions with an unresolved identity cannot be bypassed by a new live target.
    if (rules.some(rule => !rule.controlId || !catalog.some(c => c.id === rule.controlId) || matching.some(c => c.id === rule.controlId)))
        return false;
    if (matching.some(item => !item.readable) || matching.length > 1)
        return false;
    const override = scope.policy.policy.controls.filter(item => item.siteId === siteId && item.pageId === registry?.id && matching.some(c => c.id === item.rule.targetId));
    if (override.length) {
        const record = override[0];
        if (!registry?.revision || matching.length !== 1 || record.risk !== liveRisk(scope.config, scope.route, target, action, goal, answers))
            return false;
        const permitted = policyOperation(scope.policy, siteId, { id: registry.id, route: registry.route, revision: registry.revision }, matching[0]);
        if (!permitted || permitted.operation !== action.action || action.value !== undefined && !permitted.allowedValues.includes(action.value))
            return false;
    }
    return true;
}
//# sourceMappingURL=liveScope.js.map