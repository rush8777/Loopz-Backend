import { describe, expect, it } from "vitest";
import { executionValuePolicyReady, validVisitorValue, explicitVisitorValue, type ExecutionScope } from "../src/lib/skills/execution.js";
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
  it("reuses only explicit, unambiguous assignments from the visitor request", () => {
    const number = rule({ valuePolicy: "visitor_number" });
    expect(explicitVisitorValue(number, "Set Quantity to 42", "Quantity")).toBe("42");
    expect(explicitVisitorValue(number, "Set Quantity to 42.", "Quantity")).toBe("42");
    expect(explicitVisitorValue(number, "Could you set Quantity to 42?", "Quantity")).toBe("42");
    expect(explicitVisitorValue(rule(), "Set Name to Alice and Quantity to 42", "Name", ["Quantity"])).toBe("Alice");
    expect(explicitVisitorValue(rule(), "Set Name to Alice and click Submit", "Name")).toBeUndefined();
    expect(explicitVisitorValue(rule(), "Set Name to Alice then click Submit", "Name")).toBeUndefined();
    expect(explicitVisitorValue(number, "Enter 42 in Quantity", "Quantity")).toBe("42");
    expect(explicitVisitorValue(number, "Quantity: 42, Quantity: 43", "Quantity")).toBeUndefined();
    expect(explicitVisitorValue(number, "Open item 42", "Quantity")).toBeUndefined();
    expect(explicitVisitorValue(number, "With quantity 42", "Quantity")).toBe("42");
    expect(explicitVisitorValue(number, "Enter quantity 12 for me. Stop before creating the order.", "Quantity")).toBe("12");
    expect(explicitVisitorValue(number, "Order 12 boxes", "Quantity", ["Product", "Quantity"], ["boxes"], true)).toBe("12");
    expect(explicitVisitorValue(number, "Order 12 boxes for 3 people", "Quantity", ["Product", "Quantity"], ["boxes"], true)).toBeUndefined();
    expect(explicitVisitorValue(number, "Don't set Quantity to 42", "Quantity")).toBeUndefined();
    expect(explicitVisitorValue(number, "Quantity: 42 or 43", "Quantity")).toBeUndefined();
    expect(explicitVisitorValue(rule(), 'Set Name to "Alice Smith", and set Quantity to 42', "Name")).toBe("Alice Smith");
    const choice = rule({ operation: "select", valuePolicy: "visitor_choice", allowedValues: ["Blue", "Red"] });
    expect(explicitVisitorValue(choice, "Select blue for Colour", "Colour")).toBe("Blue");
    expect(explicitVisitorValue(choice, "Colour: Green", "Colour")).toBeUndefined();
    expect(explicitVisitorValue(choice, "Prepare the Blue item", "Colour")).toBe("Blue");
    expect(explicitVisitorValue(choice, "Prepare the Blue item", "Colour", [], ["Blue"])).toBeUndefined();
    expect(explicitVisitorValue(choice, "Compare Blue and Red", "Colour")).toBeUndefined();
    const named = rule({ operation: "select", valuePolicy: "visitor_choice", allowedValues: ["Atlas Packaging", "Prime Materials"] });
    expect(explicitVisitorValue(named, "Select the supplier Atlas and then order 12 boxes", "Supplier")).toBe("Atlas Packaging");
    expect(explicitVisitorValue(named, "Select Atlas", "Supplier")).toBeUndefined();
    expect(explicitVisitorValue(named, "Select supplier Atlas", "Supplier", [], ["Atlas Tools"])).toBeUndefined();
    expect(explicitVisitorValue(choice, "Do not select Blue", "Colour")).toBeUndefined();
    const checkbox = rule({ operation: "select", valuePolicy: "visitor_checkbox" });
    expect(explicitVisitorValue(checkbox, "Uncheck Include details", "Include details")).toBe("false");
    expect(explicitVisitorValue(checkbox, "Check Include details", "Include details")).toBe("true");
  });
  it("accepts only bounded clarification payloads", () => {
    const event = { event: "clarify", taskId: "761fd009-7ce7-4feb-a87b-1a3c429b11f8", revision: 1,
      clarificationId: "id", choice: "visitor", value: "hello" };
    expect(taskEvent.safeParse(event).success).toBe(true);
    expect(taskEvent.safeParse({ ...event, value: "x".repeat(161) }).success).toBe(false);
  });
});
