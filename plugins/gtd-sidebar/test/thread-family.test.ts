import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { rosterFamilies, rosterFamilyIds } from "../lib/thread-family.ts";

describe("rosterFamilyIds", () => {
  it("walks the roster's live descendants without following forks, archives, or cycles", () => {
    const thread = (
      id: string,
      parentThreadId: string | null,
      extra: { originKind?: string; isArchived?: boolean } = {},
    ) => ({
      id,
      parentThreadId,
      originKind: extra.originKind ?? null,
      isArchived: extra.isArchived ?? false,
    });
    const roster = [
      thread("root", "grandchild"),
      thread("child", "root"),
      thread("grandchild", "child"),
      thread("fork", "root", { originKind: "fork" }),
      thread("settled", "root", { isArchived: true }),
      thread("stranger", null),
    ];
    assert.deepEqual(rosterFamilyIds(roster, "root"), ["root", "child", "grandchild"]);
    assert.deepEqual(rosterFamilyIds(roster, "unknown"), ["unknown"]);
    // Many roots walk the roster once: it is not read again.
    const familyOf = rosterFamilies(roster);
    roster.length = 0;
    assert.deepEqual(familyOf("child"), ["child", "grandchild", "root"]);
    assert.deepEqual(familyOf("grandchild"), ["grandchild", "root", "child"]);
  });
});
