import { createHmac, randomBytes } from "node:crypto";

type TraceValue = string | number | boolean | null | undefined;
type TraceFields = Record<string, TraceValue | TraceValue[] | Record<string, TraceValue>[]>;

export type GeoLocalTrace = {
  events: ({ stage: string; atMs: number } & TraceFields)[];
  fingerprint(value: string): string;
  record(stage: string, fields: TraceFields): void;
};

let localTraceKey: Buffer | undefined;

export function createGeoLocalTrace(): GeoLocalTrace {
  localTraceKey ??= randomBytes(32);
  const key = localTraceKey;
  const started = performance.now();
  const events: GeoLocalTrace["events"] = [];
  return {
    events,
    fingerprint: value => createHmac("sha256", key).update(value).digest("hex").slice(0, 24),
    record(stage, fields) {
      if (events.length < 128) events.push({ stage, atMs: Math.round(performance.now() - started), ...fields });
    },
  };
}
