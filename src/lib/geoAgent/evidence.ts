export type Citation = { documentId: string; title: string; url: string | null };
export type WalkthroughContext = {
  schemaVersion: 1; workflow: string; step: number; total: number;
  state: "waiting" | "in_progress"; instruction?: string;
};

type InterfaceContext = { page: string; parent?: string; region?: string; destination?: string; position?: string };

export type GeoEvidence =
  | { schemaVersion: 1; kind: "document"; id: `K${number}`; citation: Citation; section: string | null; excerpt: string; score: number }
  | { schemaVersion: 1; kind: "skill"; id: `S${number}`; name: string; excerpt: string; intentExamples: string[]; revision: string; eligible: true }
  | { schemaVersion: 1; kind: "interface"; id: `I${number}`; label: string; role: string; excerpt: string; context?: InterfaceContext }
  | { schemaVersion: 1; kind: "observation"; id: `L${number}`; label: string; role: string; excerpt: string; context?: InterfaceContext }
  | { schemaVersion: 1; kind: "walkthrough"; id: `W${number}`; context: WalkthroughContext; excerpt: string };

export function walkthroughStatus(context: WalkthroughContext) {
  return `You’re on step ${context.step} of ${context.total} in the walkthrough.${context.state === "waiting" ? " The walkthrough is waiting for the next step." : ""}`;
}

export function providerEvidence(evidence: GeoEvidence) {
  const { schemaVersion, kind, id, excerpt } = evidence;
  const base = { schemaVersion, kind, id, excerpt };
  switch (evidence.kind) {
    case "document": return { ...base, title: evidence.citation.title, section: evidence.section };
    case "skill": return { ...base, name: evidence.name, intentExamples: evidence.intentExamples };
    case "interface":
    case "observation": return { ...base, label: evidence.label, role: evidence.role, context: evidence.context };
    case "walkthrough": return { ...base, ...evidence.context };
  }
}

export function plainEvidence(text: string) {
  return text.replace(/<[^>]*>/g, "").replace(/https?:\/\/\S+/gi, "").replace(/\[+\w\d+\]+/g, "").trim();
}

export function clipEvidence(text: string, limit: number) {
  if (text.length <= limit) return text;
  const complete = [...text.slice(0, limit + 1).matchAll(/[.!?](?=\s)/gu)].at(-1);
  return complete ? text.slice(0, complete.index + 1) : "";
}

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase().replace(/[.!?]$/, "")
    .replace(/\b(?:a|an|the)\s+/gu, "")
    .replace(/\p{L}{5,}/gu, word => /(?:ss|us|is)$/u.test(word) ? word : word.replace(/s$/u, ""))
    .replace(/\s+/g, " ").trim();
}

// Render only an approved evidence sentence, allowing articles and simple inflection.
// Require the whole sentence so a condition or negation cannot be removed from it.
export function supportsClaim(text: string, references: GeoEvidence[]) {
  const claim = normalize(text);
  if (!claim) return false;
  return references.every(evidence => {
    const approved = plainEvidence(evidence.excerpt);
    if (normalize(approved) === claim) return true;
    return approved.split(/(?<=[.!?])\s+|\n+/u)
      .some(sentence => normalize(sentence) === claim);
  });
}
