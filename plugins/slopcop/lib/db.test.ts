import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createStore, MIGRATIONS, repairIssueSchema, repairKeywordSchema } from "./db";
import type { Run } from "./types";

const databases: Database.Database[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function makeStore() {
  const database = new Database(":memory:");
  databases.push(database);
  for (const migration of MIGRATIONS) database.exec(migration);
  repairKeywordSchema(database);
  return { database, store: createStore(database) };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run_1",
    ruleId: "rule_1",
    ruleName: "triage",
    repo: "acme/widgets",
    targetKind: "issue",
    prNumber: 42,
    prTitle: "Widget fails",
    prAuthor: "dana",
    headSha: "",
    status: "reviewing",
    trigger: "manual",
    triggerEventId: null,
    mode: "shadow",
    detail: null,
    threadId: "thread_1",
    commentCount: 0,
    startedAt: 1,
    finishedAt: null,
    ...overrides,
  };
}

describe("issue persistence", () => {
  it("repairs issue tables after a migration index collision", () => {
    const database = new Database(":memory:");
    databases.push(database);
    for (const migration of MIGRATIONS.slice(0, 10)) database.exec(migration);
    database.exec(`ALTER TABLE runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'manual'`);

    repairIssueSchema(database);
    repairIssueSchema(database);
    repairKeywordSchema(database);
    repairKeywordSchema(database);

    const store = createStore(database);
    store.insertRun(makeRun());
    store.markIssueBootstrapped("acme/widgets", 100);
    store.markIssueSeen("acme/widgets", 42, 100);

    expect(store.getRun("run_1")?.targetKind).toBe("issue");
    expect(store.isIssueBootstrapped("acme/widgets")).toBe(true);
    expect(store.hasSeenIssue("acme/widgets", 42)).toBe(true);
  });

  it("round-trips the target kind and keeps PR dedupe separate", () => {
    const { store } = makeStore();
    store.insertRun(makeRun());

    expect(store.getRun("run_1")?.targetKind).toBe("issue");
    expect(store.hasRunFor("rule_1", "acme/widgets", "issue", 42, null)).toBe(true);
    expect(store.hasRunFor("rule_1", "acme/widgets", "pull_request", 42, null)).toBe(false);
  });

  it("tracks the issue backlog independently from pull requests", () => {
    const { store } = makeStore();
    expect(store.isIssueBootstrapped("acme/widgets")).toBe(false);
    expect(store.hasSeenIssue("acme/widgets", 42)).toBe(false);

    store.markIssueBootstrapped("acme/widgets", 100);
    store.markIssueSeen("acme/widgets", 42, 100);

    expect(store.isIssueBootstrapped("acme/widgets")).toBe(true);
    expect(store.hasSeenIssue("acme/widgets", 42)).toBe(true);
    expect(store.isBootstrapped("acme/widgets")).toBe(false);
  });
});

describe("run rows", () => {
  it("shows newest activity first while reconciling reused threads oldest first", () => {
    const { store } = makeStore();
    store.insertRun(makeRun({ id: "latest", startedAt: 5 }));
    store.insertRun(makeRun({ id: "older", startedAt: 1 }));
    store.insertRun(makeRun({ id: "done", startedAt: 3, status: "commented", finishedAt: 4 }));

    expect(store.listRuns({ limit: 2 }).map((run) => run.id)).toEqual(["latest", "done"]);
    expect(store.findRunByThread("thread_1")?.id).toBe("latest");
    expect(store.claimFinished(store.pendingRun("thread_1")!, 6)?.id).toBe("older");
    // A claimed run still needs verification, but no longer occupies a slot.
    expect(store.listReviewing().map((run) => run.id)).toEqual(["older", "latest"]);
    expect(store.countReviewing()).toBe(1);
  });

  it("rejects a persisted status outside the enum instead of reading it as in progress", () => {
    const { database, store } = makeStore();
    store.insertRun(makeRun());
    database.prepare(`UPDATE runs SET status = 'bogus' WHERE id = ?`).run("run_1");

    expect(() => store.getRun("run_1")).toThrow();
  });

  it("lets the first finish claim a thread's run and stops counting it as reviewing", () => {
    const { store } = makeStore();
    store.insertRun(makeRun());
    store.insertRun(makeRun({ id: "run_2", threadId: "thread_2" }));
    expect(store.countReviewing()).toBe(2);

    const poll = store.pendingRun("thread_1")!;
    const event = store.pendingRun("thread_1")!;
    expect(store.claimFinished(event, 5)?.id).toBe("run_1");
    expect(store.claimFinished(poll, 6)).toBeNull();
    expect(store.pendingRun("thread_none")).toBeNull();

    expect(store.countReviewing()).toBe(1);
    expect(store.getRun("run_1")?.finishedAt).toBe(5);
  });

  it("never applies details fetched for a previous owner to a reused thread", () => {
    const { store } = makeStore();
    store.insertRun(makeRun());
    const pending = store.pendingRun("thread_1")!;
    store.updateRun(pending.id, { status: "failed", finishedAt: 5 });
    store.insertRun(makeRun({ id: "follow-up", startedAt: 6 }));
    expect(store.claimFinished(pending, 7)).toBeNull();
    expect(store.pendingRun("thread_1")?.id).toBe("follow-up");
    expect(store.getRun("run_1")?.finishedAt).toBe(5);
  });
});

describe("run comments", () => {
  it("keeps each finding's priority, and reads rows from before priorities as none", () => {
    const { database, store } = makeStore();
    const comment = {
      runId: "run_1",
      githubId: "c1",
      kind: "inline" as const,
      path: "src/a.ts",
      line: 3,
      url: null,
      bodyExcerpt: "Off by one.",
      attribution: "marker" as const,
    };
    store.replaceComments("run_1", [
      { ...comment, priority: 1 },
      { ...comment, githubId: "c2", priority: null },
    ]);
    database
      .prepare(`INSERT INTO run_comments (run_id, github_id, kind) VALUES (?, ?, ?)`)
      .run("run_1", "legacy", "inline");

    expect(
      store.listComments("run_1").map(({ githubId, priority }) => [githubId, priority]),
    ).toEqual([
      ["c1", 1],
      ["c2", null],
      ["legacy", null],
    ]);
  });

  it("adds the priority column to a database that predates it", () => {
    const database = new Database(":memory:");
    databases.push(database);
    for (const migration of MIGRATIONS.slice(0, -1)) database.exec(migration);
    repairKeywordSchema(database);
    repairKeywordSchema(database);
    const store = createStore(database);
    store.replaceComments("run_1", [
      {
        runId: "run_1",
        githubId: "c1",
        kind: "inline",
        path: null,
        line: null,
        url: null,
        bodyExcerpt: "",
        attribution: "marker",
        priority: 3 as never,
      },
    ]);
    // P3 folded into P2, so a row recorded as P3 reads as P2.
    expect(store.listComments("run_1")[0]?.priority).toBe(2);
  });
});
