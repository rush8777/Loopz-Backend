import type { ApprovedInterface } from "../../src/lib/interfaceKnowledge/reasoning.js";

export const products = [
  ["Release manager", "Stage release", "Release controls", "Production releases"],
  ["Hiring workspace", "Assign reviewer", "Candidate review", "Interview queue"],
  ["Invoice workspace", "Export invoice", "Invoice actions", "Invoice archive"],
  ["Product experiments", "Assign variant", "Smart onboarding", "Advanced onboarding"],
  ["Support console", "Route ticket", "Inbox actions", "Escalation rules"],
] as const;

export function fixture([name, label, parent, sibling]: typeof products[number], options: {
  duplicate?: boolean; missing?: boolean; excluded?: boolean; disabled?: boolean;
} = {}): ApprovedInterface {
  const control = (id: string, label: string, parentLabel?: string) => ({
    id, label, role: "button" as const, category: "Controls" as const, description: `Button labeled ${label}.`,
    selectors: [], readable: true, parentLabel,
  });
  return {
    name,
    definition: {
      schemaVersion: 1, mode: "live", audience: "all", liveEnabled: true, staleDays: 30, skillIds: [], description: "",
      elements: [control("parent", parent), control("sibling", sibling),
        ...(!options.missing ? [{ ...control("child", label, parent), readable: !options.excluded }] : []),
        ...(options.duplicate ? [control("duplicate", label, sibling)] : [])],
    },
    observation: options.disabled ? [{ id: "child", enabled: false }] : [],
  };
}

const phrasing = [
  (label: string) => `Where is ${label}?`,
  (label: string) => `Where's ${label}?`,
  (label: string) => `Wheres ${label}`,
  (label: string) => `Can't find the ${label} button`,
  (label: string) => `Point out ${label}`,
  (label: string) => `Show me the ${label} button`,
  (label: string) => `Which part of the screen has ${label}?`,
  (label: string) => `Help me locate ${label}`,
  (label: string) => `Could you point me to ${label}?`,
  (label: string) => `WHERE IS ${label.toUpperCase()}?!`,
];

export const cases = products.flatMap(product => {
  const [page, label, parent, sibling] = product;
  return phrasing.flatMap((wording, index) => [
    { page, question: wording(label), approved: fixture(product), action: "child", slice: index < 5 ? "development" : "held-out" },
    { page, question: wording(`${label} inside ${parent}`), approved: fixture(product, { duplicate: true }), action: "child", slice: "held-out" },
    { page, question: wording(`${label} inside ${sibling}`), approved: fixture(product, { duplicate: true }), action: "duplicate", slice: "held-out" },
    { page, question: wording(`${label} inside ${parent}`), approved: fixture(product, { missing: true }), action: undefined, slice: "held-out" },
    { page, question: wording(label), approved: fixture(product, { duplicate: true }), action: undefined, slice: "held-out" },
    { page, question: wording(label), approved: fixture(product, { excluded: index % 2 === 0, disabled: index % 2 !== 0 }), action: undefined, slice: "held-out" },
  ]);
});
