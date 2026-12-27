import { describe, expect, it } from "vitest";
import { executionValuePolicyReady, validVisitorValue, type ExecutionScope } from "../src/lib/skills/execution.js";
import { taskClarification, taskEvent, type AdaptiveTask } from "../src/lib/geoAgent/task.js";

const rule = (patch: Partial<ExecutionScope> = {}): ExecutionScope => ({
  page: "/details", targetId: "field", operation: "type", allowedValues: [], valuePolicy: "visitor_text", ...patch,
});
const task: AdaptiveTask = { schemaVersion: 1, id: "task", goal: "Prepare form", step: 0, revision: 1,
  expiresAt: Date.now() + 5000, status: "guiding", plan: { kind: "workflow",
    steps: [{ page: "page", revision: "rev", control: "field", instruction: "Enter value", completion: { type: "local_value" } }] } };
describe("visitor execution values", () => {
  it("requires an explicit visitor response, not a model or fixed value", () => {
    expect(taskClarification(task, undefined, rule())).toMatchObject({ input: { type: "text", maxLength: 160 }, choices: [{ id: "manual" }] });
    expect(taskClarification(task, "Provided", rule())).toBeUndefined();
    expect(validVisitorValue(rule(), "  ")).toBe(false);
    expect(validVisitorValue(rule(), "Alice")).toBe(true);
    expect(validVisitorValue(rule(), "<script>")).toBe(false);
  });
  it("validates numerical, choice and checkbox values", () => {
    const numeric = rule({ valuePolicy: "visitor_number" });
    expect(validVisitorValue(numeric, "-1.25")).toBe(true);
    expect(validVisitorValue(numeric, "NaN")).toBe(false);
    const choice = rule({ operation: "select", valuePolicy: "visitor_choice", allowedValues: ["one", "two"] });
    expect(validVisitorValue(choice, "two")).toBe(true);
    expect(validVisitorValue(choice, "other")).toBe(false);
    expect(taskClarification(task, undefined, choice)).toMatchObject({ choices: [{ value: "one" }, { value: "two" }, { id: "manual" }] });
    const checkbox = rule({ operation: "select", valuePolicy: "visitor_checkbox" });
    expect(validVisitorValue(checkbox, "false")).toBe(true);
    expect(validVisitorValue(checkbox, "yes")).toBe(false);
    expect(executionValuePolicyReady(rule({ operation: "select", valuePolicy: "visitor_choice" }))).toBe(false);
    expect(executionValuePolicyReady(rule({ operation: "type", valuePolicy: undefined }))).toBe(false);
  });
  it("accepts only bounded clarification payloads", () => {
    const event = { event: "clarify", taskId: "761fd009-7ce7-4feb-a87b-1a3c429b11f8", revision: 1,
      clarificationId: "id", choice: "visitor", value: "hello" };
    expect(taskEvent.safeParse(event).success).toBe(true);
    expect(taskEvent.safeParse({ ...event, value: "x".repeat(161) }).success).toBe(false);
  });
});
