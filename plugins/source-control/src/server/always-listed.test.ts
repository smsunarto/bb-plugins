import { expect, test } from "vite-plus/test";
import { writeGuideTool } from "./guides.ts";

// Antigravity serves tools it does not list behind bb_search_tools; a guide run exists to call its one tool.
test("the guide run's tool stays listed for agents that defer tools behind search", () => {
  expect(writeGuideTool({} as never).experimental_alwaysListed).toBe(true);
});
