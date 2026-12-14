import { createHash } from "node:crypto";
import { checkedSemantics, safeOrdinaryAction } from "../knowledge/actionSemantics.js";
export const objectiveKey = (objective) => createHash("sha256").update(objective.trim()).digest("hex");
const normalized = (value) => value.normalize("NFKC").trim().toLowerCase();
/** The model interprets knowledge at ingestion. Retrieval supplies relevance;
 * this function only validates references, permissions, ambiguity and risk. */
export function trustedCandidates(matches, objective) {
    const rows = matches.flatMap(match => {
        const metadata = checkedSemantics(match.actionSemantics, match.content);
        return metadata ? [{ match, actions: metadata.actions }] : [];
    });
    const all = rows.flatMap(({ match, actions }) => actions.map((item, index) => ({ match, item, index, actions })));
    const conflict = (candidate) => all.some(({ item }) => !safeOrdinaryAction(item) &&
        (normalized(item.entity) === normalized(candidate.entity) && normalized(item.operation) === normalized(candidate.operation) ||
            item.names.some(name => candidate.names.some(other => normalized(name.label) === normalized(other.label)))));
    const entries = all.flatMap(({ match, item, index, actions }) => {
        if (!safeOrdinaryAction(item) || conflict(item))
            return [];
        const reveals = item.reveals.flatMap(next => {
            const child = actions[next];
            if (!child || !safeOrdinaryAction(child) || conflict(child))
                return [];
            return child.names.flatMap(name => child.roles.map(role => ({ label: name.label, role, action: next })));
        }).slice(0, 8);
        return item.names.map(name => ({ label: name.label, kind: name.kind, chunk: match.chunkId, instruction: item.quote,
            operation: item.operation, entity: item.entity, roles: item.roles, action: index, objective: objectiveKey(objective), reveals }));
    });
    // Same label spanning distinct operations or entities is not a valid temporary identity.
    return entries.filter((entry, index) => !entries.some(other => normalized(other.label) === normalized(entry.label) &&
        (normalized(other.operation) !== normalized(entry.operation) || normalized(other.entity) !== normalized(entry.entity))) &&
        entries.findIndex(other => normalized(other.label) === normalized(entry.label)) === index).slice(0, 24);
}
export function groundedFor(proof, objective, label, role) {
    return proof?.objective === objectiveKey(objective) && proof.label === label && proof.roles?.some(item => item === role) ? proof : undefined;
}
export function verifiedReveal(parent, child, role) {
    return !!parent && !!child && parent.chunk === child.chunk && parent.objective === child.objective &&
        parent.reveals?.some(item => item.label === child.label && item.role === role && item.action === child.action);
}
//# sourceMappingURL=trusted.js.map