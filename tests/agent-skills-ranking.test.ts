import { expect, it } from "vitest";
import { rankSkills } from "../src/lib/skills/ranking.js";

const skills = ["Create invoice", "Download invoice", "Invite team member"].map((name, index) => ({ name, id: String(index),
  versionId: "a", similarity: null, metadata: { name, description: name, intentExamples: [name], keywords: [], preconditions: [] } }));

it("returns multiple eligible topics for a broad query and ranks specific and misspelled labels", () => {
  expect(rankSkills("invoice", skills).map(skill => skill.name)).toEqual(["Create invoice", "Download invoice"]);
  expect(rankSkills("download invoce", skills).map(skill => skill.name)).toEqual(["Download invoice", "Create invoice"]);
  expect(rankSkills("member", skills).map(skill => skill.name)).toEqual(["Invite team member"]);
});

it("uses semantic relevance without requiring known workflow words", () => {
  expect(rankSkills("facturación", skills.map(skill => ({ ...skill, similarity: skill.id === "0" ? 0.83 : null }))))
    .toEqual([expect.objectContaining({ id: "0", score: 0.83 })]);
});
