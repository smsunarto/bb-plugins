// The port table (scripts/port-yoji.ts) agrees with the files: each ported copy's header names its kind, and each copy
// marked verbatim is yoji's file. The second needs yoji's source at the pinned commit (YOJI_CHECKOUT, else ~/git/yoji);
// without one it's skipped, and `bun scripts/port-yoji.ts <checkout>` runs the same check.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { disagreeing, staleHeaders, YOJI_COMMIT } from "../scripts/port-yoji";

const root = fileURLToPath(new URL("..", import.meta.url));
const yoji = process.env.YOJI_CHECKOUT ?? join(process.env.HOME ?? "", "git/yoji");
const pinned = (() => {
  if (!existsSync(join(yoji, ".git"))) return false;
  try {
    return execFileSync("git", ["-C", yoji, "rev-parse", "HEAD"], { encoding: "utf8" }).startsWith(
      YOJI_COMMIT,
    );
  } catch {
    return false;
  }
})();

it("gives every ported copy the header of its kind", () => {
  expect(staleHeaders(root)).toEqual([]);
});

it.skipIf(!pinned)("keeps every copy marked verbatim byte for byte yoji's (round 4, #6)", () => {
  expect(disagreeing(root, yoji)).toEqual([]);
});
