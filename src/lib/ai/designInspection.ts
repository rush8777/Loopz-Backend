import type { ThemeInspection } from "../themes/designProposal.js";

export const pendingInspections = new Map<string, {
    owner: string; revision: number; widgets: ReadonlySet<string>; finish: (result: ThemeInspection) => void;
  }>();

export function inspectDesignCandidate(
  owner: string, revision: number, keys: string[], signal: AbortSignal, send: (id: string) => void,
) {
  return new Promise<ThemeInspection>(resolve => {
    if (signal.aborted || keys.length === 0 || keys.length > 20 || pendingInspections.size >= 64) {
      resolve({ state: "unavailable" });
      return;
    }
    const id = crypto.randomUUID();
    const finish = (result: ThemeInspection) => {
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
