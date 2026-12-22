import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, onTestFinished, test } from "vitest";
import { openStore } from "./store.ts";
import type { Round } from "./store/rounds.ts";

const [A, B, C, OTHER] = ["thr_a", "thr_b", "thr_c", "thr_other"] as const;
const TASK = "issue-1";

// Rounds that switch-model left on a former Captain id before it moved them.
describe.each([
  { native: false, column: "task_id" },
  { native: true, column: "linear_issue_id" },
])("stranded rounds keyed by $column", ({ native, column }) => {
  function stranded(predecessors: [owner: string, former: string][]) {
    const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
    onTestFinished(() => harness.lifecycle.dispose());
    const load = () => openStore(bb, native);
    const store = load();
    const db = bb.storage.database();
    for (const pair of predecessors)
      db.prepare("INSERT INTO captain_predecessors(captain_id,former_id) VALUES(?,?)").run(...pair);
    /** Record the task's next saves as the plugin does: from its latest round, or a fresh one. */
    const save = (captainId: string, labels: string[], patch: Partial<Round> = {}) => {
      for (const label of labels) {
        const round = store.reviewRound(captainId, patch.taskId ?? TASK);
        store.saveRound({ ...(round ?? fresh(captainId)), ...patch, currentSha: label }, 1);
      }
    };
    const rows = () =>
      db
        .prepare<[], Record<string, unknown> & { captain_id: string; version: number }>(
          "SELECT rowid,* FROM review_rounds ORDER BY rowid",
        )
        .all();
    const content = () => rows().map(({ captain_id: _c, version: _v, ...rest }) => rest);
    const placed = () => rows().map((r) => [r.captain_id, r["current_sha"], r.version]);
    return { db, load, save, rows, content, placed };
  }

  test("move to the successor unchanged, once", () => {
    const { db, load, save, content, placed } = stranded([[B, A]]);
    save(A, ["a1", "a2"]);
    save(A, ["x1"], { taskId: "issue-2" });
    save(OTHER, ["o1"]);
    const before = content();
    expect(before[0]).toMatchObject({ [column]: TASK });
    const store = load();
    expect(content()).toEqual(before);
    expect(placed()).toEqual([
      [B, "a1", 1],
      [B, "a2", 2],
      [B, "x1", 1],
      [OTHER, "o1", 1],
    ]);
    expect(store.reviewRound(B, TASK)).toMatchObject({ currentSha: "a2", version: 2 });
    expect(store.reviewRound(B, "issue-2")?.currentSha).toBe("x1");
    expect(store.reviewRound(A, TASK)).toBeNull();
    db.exec(
      "CREATE TRIGGER no_writes BEFORE UPDATE ON review_rounds BEGIN SELECT RAISE(ABORT,'repeated write'); END",
    );
    const repaired = placed();
    load();
    expect(placed()).toEqual(repaired);
  });

  test("from several former ids collect on the last Captain, newest round read", () => {
    const { load, save, content, placed } = stranded([
      [C, A],
      [C, B],
    ]);
    save(A, ["a1", "a2", "a3"]);
    save(B, ["b1"]);
    const before = content();
    const store = load();
    expect(content()).toEqual(before);
    expect(placed()).toEqual([
      [C, "a1", 1],
      [C, "a2", 2],
      [C, "a3", 3],
      [C, "b1", 4],
    ]);
    expect(store.reviewRound(C, TASK)?.currentSha).toBe("b1");
  });

  test("follow behind a fresh round the successor already recorded", () => {
    const { load, save, content, placed } = stranded([[B, A]]);
    save(A, ["a1", "a2", "a3"]);
    save(B, ["b1", "b2"]);
    const before = content();
    const store = load();
    expect(content()).toEqual(before);
    expect(placed()).toEqual([
      [B, "a1", 1],
      [B, "a2", 2],
      [B, "a3", 3],
      [B, "b1", 4],
      [B, "b2", 5],
    ]);
    const newest = store.reviewRound(B, TASK)!;
    expect(newest.currentSha).toBe("b2");
    store.saveRound({ ...newest, currentSha: "b3" }, 2);
    expect(store.reviewRound(B, TASK)).toMatchObject({ currentSha: "b3", version: 6 });
    // A second editor holding the same snapshot is still refused.
    expect(() => store.saveRound(newest, 3)).toThrow(/UNIQUE/u);
  });

  test("leave room for a fresh local round to be promoted to a repo the old rounds used", () => {
    const { load, save } = stranded([[B, A]]);
    save(A, ["a1"], { repo: "local:x" });
    save(A, ["a2", "a3"], { repo: "org/a" });
    save(B, ["b1"], { repo: "local:x" });
    const store = load();
    const newest = store.reviewRound(B, TASK)!;
    expect(newest.currentSha).toBe("b1");
    store.saveRound({ ...newest, repo: "org/a", currentSha: "b2" }, 2);
    expect(store.reviewRound(B, TASK)?.currentSha).toBe("b2");
  });

  test.each<[string, [string, string][]]>([
    ["no recorded owner", [[C, B]]],
    [
      "two recorded owners",
      [
        [B, A],
        [C, A],
      ],
    ],
  ])("stay put with %s", (_name, predecessors) => {
    const { load, save, rows } = stranded(predecessors);
    save(A, ["a1"]);
    const before = rows();
    load();
    expect(rows()).toEqual(before);
  });
});

function fresh(captainId: string): Round {
  return {
    bbProjectId: "proj_a",
    captainId,
    taskId: TASK,
    repo: "org/a",
    hostId: null,
    targetRepo: "org/a",
    branch: "feature",
    round: 1,
    version: 0,
    baseRef: "main",
    baseSha: "base",
    priorSha: null,
    priorBase: null,
    currentSha: "",
    reviewerThreadId: "thr_reviewer",
    sourceReportCommentId: null,
    sourceReportToken: null,
    reportFloor: 0,
    findings: [{ id: "F1", severity: "high", blocker: true, detail: "x", introduced: 1 }],
    dispositions: {},
    acceptedDecisions: [],
    fixtureRefs: [],
    checkEvidence: [],
    finalRound: false,
    rescopeReason: null,
    standaloneBaseline: null,
    updatedAt: 0,
  };
}
