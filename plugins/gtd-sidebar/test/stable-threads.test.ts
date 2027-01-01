import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { retainUnchangedThreads } from "../lib/stable-threads.ts";

const thread = (id: string, title: string) => ({
  id,
  title,
  environment: { id: `env-${id}`, branchName: "main" },
  activity: { added: 1, removed: 0 },
});

describe("retainUnchangedThreads", () => {
  it("keeps the previous object for every thread bb rebuilt without a change", () => {
    const previous = [thread("a", "Alpha"), thread("b", "Beta"), thread("c", "Gamma")];
    // bb's rename of "b" hands back fresh objects for all three threads.
    const next = [thread("a", "Alpha"), thread("b", "Beta, renamed"), thread("c", "Gamma")];

    const retained = retainUnchangedThreads(previous, next);

    assert.equal(retained[0], previous[0]);
    assert.equal(retained[1], next[1]);
    assert.equal(retained[2], previous[2]);
    assert.equal(retained[1]!.title, "Beta, renamed");
  });
});
