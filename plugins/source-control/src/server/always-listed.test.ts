import { expect, test } from "vitest";
import { writeGuideTool } from "./guides.ts";
import { reportFindingsTool } from "./review-start.ts";

// Antigravity serves tools it does not list behind bb_search_tools; a review or guide run exists to call its one tool.
test("the review and guide runs' tools stay listed for agents that defer tools behind search", () => {
  expect(reportFindingsTool({} as never).experimental_alwaysListed).toBe(true);
  expect(writeGuideTool({} as never).experimental_alwaysListed).toBe(true);
});
