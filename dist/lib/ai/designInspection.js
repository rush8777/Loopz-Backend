export const pendingInspections = new Map();
export function inspectDesignCandidate(owner, revision, keys, signal, send) {
    return new Promise(resolve => {
        if (signal.aborted || keys.length === 0 || keys.length > 20 || pendingInspections.size >= 64) {
            resolve({ state: "unavailable" });
            return;
        }
        const id = crypto.randomUUID();
        const finish = (result) => {
            clearTimeout(timer);
            signal.removeEventListener("abort", stop);
            pendingInspections.delete(id);
            resolve(result);
        };
        const stop = () => finish({ state: "unavailable" });
        const timer = setTimeout(stop, 5_000);
        signal.addEventListener("abort", stop, { once: true });
        pendingInspections.set(id, { owner, revision, widgets: new Set(keys), finish });
        send(id);
    });
}
//# sourceMappingURL=designInspection.js.map