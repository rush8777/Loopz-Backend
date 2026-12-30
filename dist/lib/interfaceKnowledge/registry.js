import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { interfacePages as pages } from "../../db/schema.js";
import { interfaceDefinition, interfaceElementKey, MAX_ELEMENTS, matchInterfaceRoute } from "./contracts.js";
import { currentSemantics, genericDescription } from "./semantics.js";
import { hasRestrictedActionWording } from "../knowledge/actionSemantics.js";
import { isInterfaceDevUrl, isLoopback, sameInterfaceEnvironment } from "./pageUrl.js";
export const pageScope = (scope) => and(eq(pages.orgId, scope.orgId), eq(pages.siteId, scope.siteId));
export async function currentInterfacePage(db, scope, url, verified) {
    if (isLoopback(url) && !isInterfaceDevUrl(url))
        return null;
    const available = and(pageScope(scope), eq(pages.enabled, true), eq(pages.archived, false), isNotNull(pages.revision), verified ? undefined : sql `json_extract(${pages.active}, '$.audience') = 'all'`);
    const rows = await db.select({ id: pages.id, route: pages.route, launchUrl: pages.launchUrl }).from(pages).where(available).limit(250);
    const matches = rows.filter(page => sameInterfaceEnvironment(page.launchUrl, url) && matchInterfaceRoute(page.route, url.pathname));
    if (matches.length !== 1)
        return null;
    const page = await db.query.interfacePages.findFirst({ where: and(available, eq(pages.id, matches[0].id)) });
    const checked = interfaceDefinition.safeParse(page?.active);
    return page?.revision && checked.success ? { ...page, active: checked.data, revision: page.revision } : null;
}
export function pageStatus(page) {
    if (page.archived)
        return "archived";
    if (!page.enabled)
        return "disabled";
    if (!page.active)
        return "draft";
    return page.lastScannedAt && Date.now() - page.lastScannedAt.getTime() > page.active.staleDays * 86_400_000 ? "outdated" : "ready";
}
export function summarizePage(page) {
    const { id, name, route, launchUrl, version, enabled, archived, revision, lastScannedAt, updatedAt } = page;
    return { id, name, route, launchUrl, version, enabled, archived, revision, lastScannedAt, updatedAt, status: pageStatus(page),
        draftLiveEnabled: page.draft.liveEnabled, mode: page.active?.mode ?? page.draft.mode, liveEnabled: !!page.active?.liveEnabled && enabled && !archived,
        elementCount: page.active?.elements.filter(element => element.readable).length ?? 0, skillCount: page.active?.skillIds.length ?? 0 };
}
export function restrictActive(active, draft) {
    if (!active)
        return null;
    const next = new Map(draft.elements.map(element => [element.id, element]));
    const elements = active.elements.map(element => {
        const updated = next.get(element.id);
        if (element.readable && !updated?.readable)
            return { ...element, readable: false };
        if (element.destination && element.destination !== updated?.destination) {
            return { ...element, destination: undefined, ...(element.semantic?.evidence.kind === "destination"
                    ? { description: "", semantic: undefined } : {}) };
        }
        return element;
    });
    return { ...active, elements, liveEnabled: active.liveEnabled && draft.liveEnabled,
        ...(active.ordinaryDiscovery && (!draft.ordinaryDiscovery || !draft.discoverEnabled || draft.mode !== "live") && { ordinaryDiscovery: false }),
        ...(active.discoverEnabled && (!draft.discoverEnabled || draft.mode !== "live") && { discoverEnabled: false }),
        audience: draft.audience === "verified" ? "verified" : active.audience };
}
export function rescan(page, input, now) {
    const elements = [...page.draft.elements];
    const differences = { unchanged: 0, added: 0, missing: 0, changed: 0, ambiguous: 0, overflow: 0 };
    const seen = new Set();
    const matched = [];
    const counts = new Map();
    const names = new Map();
    const nameKey = (candidate) => interfaceElementKey({ ...candidate, selectors: [] });
    for (const candidate of input.elements) {
        const key = interfaceElementKey(candidate);
        const name = nameKey(candidate);
        counts.set(key, (counts.get(key) ?? 0) + 1);
        names.set(name, (names.get(name) ?? 0) + 1);
    }
    for (const [inputIndex, candidate] of input.elements.entries()) {
        const key = interfaceElementKey(candidate);
        if ((counts.get(key) ?? 0) > 1 || !candidate.selectors.length && (names.get(nameKey(candidate)) ?? 0) > 1) {
            differences.ambiguous++;
            continue;
        }
        const selectors = new Set(candidate.selectors);
        const sameRole = elements.filter(element => element.role === candidate.role);
        const locatorMatches = sameRole.filter(element => element.selectors.some(selector => selectors.has(selector)));
        const matches = locatorMatches.length ? locatorMatches : sameRole.filter(element => (!element.selectors.length || !candidate.selectors.length)
            && element.label.toLowerCase() === candidate.label.toLowerCase() && element.container === candidate.container);
        if (matches.length > 1) {
            differences.ambiguous++;
            continue;
        }
        const previous = matches[0];
        if (sameRole.some(element => element !== previous && interfaceElementKey(element) === key)) {
            differences.ambiguous++;
            continue;
        }
        if (previous) {
            if (seen.has(previous.id)) {
                differences.ambiguous++;
                continue;
            }
            seen.add(previous.id);
            const changed = previous.label !== candidate.label || previous.container !== candidate.container
                || previous.parentLabel !== candidate.parentLabel || previous.destination !== candidate.destination
                || JSON.stringify(previous.selectors) !== JSON.stringify(candidate.selectors);
            const index = elements.indexOf(previous);
            const keepDescription = previous.descriptionEdited || !!previous.semantic || !genericDescription(previous);
            elements[index] = { ...previous, region: undefined, parentLabel: undefined, destination: undefined, ...candidate,
                description: keepDescription ? previous.description : candidate.description || previous.description,
                readable: !changed && previous.readable, lastObservedAt: now.toISOString() };
            matched.push({ index: inputIndex, id: previous.id });
            differences[changed ? "changed" : "unchanged"]++;
        }
        else if (elements.length < MAX_ELEMENTS) {
            const id = randomUUID();
            seen.add(id);
            elements.push({ ...candidate, id, readable: false, lastObservedAt: now.toISOString() });
            matched.push({ index: inputIndex, id });
            differences.added++;
        }
        else
            differences.overflow++;
    }
    // Missing elements stay available in the previous revision until curated.
    differences.missing = page.draft.elements.filter(element => !seen.has(element.id)).length;
    return { draft: interfaceDefinition.parse({ ...page.draft, elements }), differences, matched };
}
/** Auto-publication only adds newly witnessed, uniquely locatable controls.
 * Never promote previously excluded/changed controls or unsaved admin edits. */
export function autoApproveScan(page, draft, matched, complete, staged = new Set()) {
    const previous = new Map(page.draft.elements.map(element => [element.id, element]));
    const observed = new Set(matched.map(item => item.id));
    const active = new Map(page.active?.elements.map(element => [element.id, element]));
    const locatorCounts = new Map();
    for (const element of draft.elements)
        for (const selector of element.selectors)
            locatorCounts.set(selector, (locatorCounts.get(selector) ?? 0) + 1);
    const promoted = new Set();
    const elements = draft.elements.map(element => {
        if (!observed.has(element.id))
            return complete && previous.has(element.id) ? { ...element, readable: false } : element;
        if (!staged.has(element.id) || active.has(element.id) || element.descriptionEdited || !currentSemantics(element) || hasRestrictedActionWording(element.label + " " + element.description) || !element.selectors.length || !element.selectors.every(selector => locatorCounts.get(selector) === 1))
            return element;
        // Retain the original validated enrichment and its provenance.
        promoted.add(element.id);
        return { ...element, readable: true };
    });
    const result = interfaceDefinition.parse({ ...draft, ...(!page.active && promoted.size > 0 && { liveEnabled: true }), elements });
    const published = elements.flatMap(element => {
        const before = active.get(element.id);
        if (!before && promoted.has(element.id))
            return [element];
        if (!before)
            return [];
        // Preserve the approved definition; immediately withdraw changed or missing controls.
        return [{ ...before, readable: before.readable && element.readable }];
    });
    if (!page.active && !promoted.size)
        return { draft: result, active: null };
    const definition = interfaceDefinition.parse({ ...(page.active ?? { ...page.draft, elements: [], liveEnabled: true }), elements: published });
    return { draft: result, active: definition };
}
//# sourceMappingURL=registry.js.map