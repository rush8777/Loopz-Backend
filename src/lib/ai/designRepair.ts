import type { DesignDiagnostic } from "../themes/widgetPresentationCss.js";

export function designFailureSignature(issues: readonly DesignDiagnostic[]): string {
  return issues.map(issue => [issue.stage, issue.code, issue.widget, issue.path, issue.selector, issue.property, issue.value, issue.message].join("|")).sort().join("\n");
}

export function designRequirementEvidence(request: string, evidence: string) {
  const requirements: string[] = [];
  const diagnostics: DesignDiagnostic[] = [];
  if (/\b(?:or|avoid|without|remove|instead of|keep|except|no|never|less)\b/i.test(request)) return { requirements, diagnostics };
  const require = (present: boolean, code: string, achieved: string, missing: string) => {
    if (present) requirements.push(achieved);
    else diagnostics.push({ stage: "requirements", code, message: missing });
  };
  for (const color of [...new Set(request.match(/#[\da-f]{6}\b/gi) ?? [])].slice(0, 4)) {
    require(evidence.toLowerCase().includes(color.toLowerCase()), "missing_color", `Requested color ${color} appears in the change.`, `Use the explicitly requested color ${color} in the affected design.`);
  }
  if (/\b(?:a|with|using|add|use)\s+(?:(?:purple|blue|linear|radial|subtle|soft)\s+)*gradient\b/i.test(request)) {
    require(/-gradient\(/.test(evidence), "missing_gradient", "Gradient declaration found in the change.", "Add a scoped gradient to satisfy the explicit gradient request.");
  }
  if (/\b(?:split layout|two-column layout)\b/i.test(request)) {
    require(/grid-template-columns\s*:|flex-direction\s*:\s*row|"direction"\s*:\s*"row"/.test(evidence), "missing_split_layout",
      "Column or row layout found in the change.", "Use a scoped grid with multiple columns or a flex row for the explicitly requested split layout.");
  }
  return { requirements, diagnostics };
}
