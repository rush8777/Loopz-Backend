import { createHmac, randomBytes } from "node:crypto";
let localTraceKey;
export function createGeoLocalTrace() {
    localTraceKey ??= randomBytes(32);
    const key = localTraceKey;
    const started = performance.now();
    const events = [];
    return {
        events,
        fingerprint: value => createHmac("sha256", key).update(value).digest("hex").slice(0, 24),
        record(stage, fields) {
            if (events.length < 128)
                events.push({ stage, atMs: Math.round(performance.now() - started), ...fields });
        },
    };
}
//# sourceMappingURL=localTrace.js.map