// Bun reloads this preload in each isolated test file. The owner releases
// its root after all tests, before another file starts in the same process.
import { afterAll } from "bun:test";
import { claimTestTmpRoot } from "./test-tmp-root.mjs";

const release = claimTestTmpRoot();
if (release) afterAll(release);
