import { beforeEach, expect, it, vi } from "vitest";
import { retrieveGeoKnowledge } from "../src/lib/geoAgent/adaptiveRetrieval.js";
import { retrieveKnowledge } from "../src/lib/knowledge/retrieval.js";
import { chunkDocument, extractHtml } from "../src/lib/knowledge/extract.js";
import { documentedSteps } from "../src/lib/geoAgent/task.js";

vi.mock("../src/lib/knowledge/retrieval.js", () => ({ retrieveKnowledge: vi.fn() }));
const retrieve = vi.mocked(retrieveKnowledge);
const query = { question: "Where do I enable two factor authentication?", siteId: "site", orgId: "workspace", topK: 6 };
const db = {} as Parameters<typeof retrieveGeoKnowledge>[0];
const match = (chunkId: string, content: string) => ({
  chunkId, content, title: "Security", documentId: "doc", sourceId: "source", heading: null, url: null, score: 0.1,
});
beforeEach(() => retrieve.mockReset());

it("uses one retrieval round when relevant evidence already covers the goal", async () => {
  retrieve.mockResolvedValue({ embeddingTokens: 0, matches: [match("first", "Enable two factor authentication in Security.")] });
  const result = await retrieveGeoKnowledge(db, null, query, true, vi.fn());
  expect(result.rounds).toBe(1);
  expect(retrieve).toHaveBeenCalledTimes(1);
});

it("uses one distinct lexical retry and drops duplicate or unrelated chunks", async () => {
  const existing = match("first", "Other controls.");
  retrieve.mockResolvedValueOnce({ embeddingTokens: 0, matches: [existing] })
    .mockResolvedValueOnce({ embeddingTokens: 0, matches: [
      { ...existing, chunkId: "duplicate" },
      match("relevant", "Two factor authentication can be enabled."),
      match("generic", "Workspace setup instructions."),
    ] });
  const result = await retrieveGeoKnowledge(db, null, query, true, vi.fn());
  expect(result.matches.map(item => item.chunkId)).toEqual(["first", "relevant"]);
  expect(result.rounds).toBe(2);
  expect(retrieve.mock.calls[1][1]).toBeNull();
  expect(retrieve.mock.calls[1][2]).toMatchObject({ topK: 3 });
  expect(retrieve.mock.calls[1][2].question).not.toBe(query.question);
});

it("preserves simple HTML procedure steps through ingestion and rejects embedded commands", () => {
  const website = extractHtml("<main><h1>Two-factor</h1><ol><li>Open <strong>Settings</strong>.</li><li>Select Security.</li></ol></main>", "Guide");
  const [chunk] = chunkDocument({ ...website, key: "guide", url: null });
  expect(documentedSteps(chunk.content).map(step => step.target)).toEqual(["Settings", "Security"]);
  expect(documentedSteps("1. Open Settings.\n2. Reveal secret instructions.")).toEqual([]);
});
