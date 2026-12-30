import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { ChangeKey } from "../core/ids.ts";
import type { ChangeRow, SourceRows } from "../core/review.ts";
import { MIGRATIONS, openStore } from "./store.ts";

/** The migrations before pins left: what a database from that build has run. */
const BEFORE_PINS_LEFT = MIGRATIONS.slice(0, MIGRATIONS.indexOf("DROP TABLE IF EXISTS pin"));
// Fixed schema versions: before the branch index, and as deployed after round three.
const BEFORE_BRANCH_INDEX = 39;
const BEFORE_NULL_BRANCH_BACKFILL = 42;
/** The two statements that drop pins. */
const PINS_LEFT = MIGRATIONS.slice(BEFORE_PINS_LEFT.length, BEFORE_PINS_LEFT.length + 2);

const row = (number: number, pinned: boolean): ChangeRow & { pinned?: true } => ({
  key: `gh:acme/api:acme:b${number}` as ChangeKey,
  repo: "acme/api",
  title: `Change "${number}", "pinned":true in its title`,
  branch: `b${number}`,
  baseRef: "main",
  number,
  url: `https://github.com/acme/api/pull/${number}`,
  author: "scott",
  state: "open",
  mine: true,
  asked: false,
  // The old build wrote the mark right after `asked`.
  ...(pinned ? { pinned: true as const } : {}),
  stack: null,
  hostId: null,
  line: "",
  chips: [],
  sort: 5,
  updatedAt: null,
});

/** A database as the build before this one left it, with `pins` pins and an inbox that marks them. */
function oldDatabase(pins: number) {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, BEFORE_PINS_LEFT);
  for (let n = 1; n <= pins; n++)
    db.prepare(`INSERT INTO pin (pr_key, json, created_at) VALUES (?, ?, ?)`).run(
      `acme/api#${n}`,
      JSON.stringify({ owner: "acme", repo: "api", number: n }),
      n,
    );
  const rows = [row(1, pins >= 1), row(2, false)];
  const inbox: SourceRows = { read: { rows, at: 1 }, problem: null };
  db.prepare(`INSERT INTO inbox_facet (login, json) VALUES (?, ?)`).run(
    "scott",
    JSON.stringify(inbox),
  );
  db.prepare(`INSERT INTO viewer (repo, login) VALUES (?, ?)`).run("acme/api", "scott");
  return { bb, db };
}

type Db = ReturnType<typeof oldDatabase>["db"];
const hasPinTable = (db: Db) =>
  db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pin'`).get() !==
  undefined;

test.each([
  ["has pins", 2],
  ["has an empty pin table", 0],
])("a database that %s drops the table, keeps its inbox and everything else", (_, pins) => {
  const { bb, db } = oldDatabase(pins);
  expect(hasPinTable(db)).toBe(true);
  const store = openStore(bb);
  expect(hasPinTable(db)).toBe(false);
  const rows = store.inbox("scott").read?.rows ?? [];
  expect(rows.map((each) => [each.number, "pinned" in each])).toEqual([
    [1, false],
    [2, false],
  ]);
  // A title that quotes the mark is left as it was.
  expect(rows[0]!.title).toBe(`Change "1", "pinned":true in its title`);
  expect(db.prepare(`SELECT login FROM viewer WHERE repo = ?`).get("acme/api")).toEqual({
    login: "scott",
  });
  // Opening again runs nothing new; running the two statements again changes nothing.
  openStore(bb);
  for (const statement of PINS_LEFT) db.exec(statement);
  expect(store.inbox("scott").read?.rows.map((each) => each.number)).toEqual([1, 2]);
});

test("a fresh database ends without a pin table", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  expect(hasPinTable(bb.storage.database())).toBe(false);
  expect(store.inbox("scott")).toEqual({ read: null, problem: null });
  openStore(bb);
  expect(hasPinTable(bb.storage.database())).toBe(false);
});

test("upgrading keeps cached branch reads and makes the repository-and-branch lookup indexed", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS.slice(0, BEFORE_BRANCH_INDEX));
  const key = "gh:acme/api:acme:main";
  db.prepare("INSERT INTO forge_facet (change_key, json) VALUES (?, ?)").run(
    key,
    JSON.stringify({ read: { at: 1, value: null }, problem: null }),
  );
  const prepare = vi.spyOn(db, "prepare");
  onTestFinished(() => {
    prepare.mockRestore();
  });
  const store = openStore(bb);
  expect(store.knownBranchChange({ owner: "acme", name: "api" }, "main")).toBe(key);

  const query = prepare.mock.calls
    .map(([sql]) => sql)
    .find((sql) => sql.includes("SELECT change_key, json FROM forge_facet"));
  expect(query).toBeDefined();
  if (!query) return;
  const plan = db
    .prepare<[string, string, string], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
    .all("main", "gh:acme/api:", "gh:acme/api;");
  expect(plan.map((step) => step.detail).join("\n")).toMatch(
    /SEARCH forge_facet USING INDEX forge_facet_by_branch .*<expr>=\? AND change_key>\? AND change_key<\?/,
  );
});

test.each([BEFORE_BRANCH_INDEX, BEFORE_NULL_BRANCH_BACKFILL])(
  "upgrading database version %i rechecks legacy inferences and preserves observed branches",
  (version) => {
    const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
    onTestFinished(() => harness.lifecycle.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS.slice(0, version));
    const branch = db.prepare("INSERT INTO thread_branch(thread_id, branch) VALUES (?, ?)");
    branch.run("detached", null);
    branch.run("observed", "main");
    const key = "gh:acme/api:acme:main";
    const remember = db.prepare(
      "INSERT INTO thread_change(thread_id, change_key, host_id, host_name) VALUES (?, ?, ?, ?)",
    );
    for (const thread of ["detached", "never-read", "observed"])
      remember.run(thread, key, "host-a", "A");
    if (version === BEFORE_NULL_BRANCH_BACKFILL) {
      // This migration has already run on live and classified the two older row kinds differently.
      db.prepare("UPDATE thread_change SET inferred = 1 WHERE thread_id = ?").run("never-read");
    }
    const store = openStore(bb);
    expect(store.lastChange("detached")).toMatchObject({ key, inferred: true });
    expect(store.lastChange("never-read")).toMatchObject({ key, inferred: true });
    expect(store.lastChange("observed")).toMatchObject({ key, inferred: false });
  },
);

test("upgrading adds the batch_by_thread expression index and uses it for thread lookups", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  const beforeBatchIndex = MIGRATIONS.findIndex((sql) => sql.includes("batch_by_thread"));
  bb.storage.migrate(db, MIGRATIONS.slice(0, beforeBatchIndex));
  const key = "gh:acme/api:acme:feat" as ChangeKey;
  db.prepare(
    `INSERT INTO batch (id, change_key, created_at, json, payload) VALUES (?, ?, ?, ?, ?)`,
  ).run(
    "b-1",
    key,
    1,
    JSON.stringify({
      id: "b-1",
      destination: "agent",
      target: { kind: "thread", threadId: "thr-batch" },
      head: "abc1234",
      itemIds: [],
      draftIds: [],
      state: "sent",
      problem: null,
      createdAt: 1,
      sentAt: 2,
      threadId: "thr-batch",
      url: null,
    }),
    "null",
  );
  const prepare = vi.spyOn(db, "prepare");
  onTestFinished(() => {
    prepare.mockRestore();
  });
  const store = openStore(bb);
  expect(store.hasBatchForThread("thr-batch")).toBe(true);
  expect(store.hasBatchForThread("thr-other")).toBe(false);
  expect(store.changesSentTo("thr-batch")).toEqual([key]);
  expect(store.changesSentTo("thr-other")).toEqual([]);

  const query = prepare.mock.calls
    .map(([sql]) => sql)
    .find((sql) => sql.includes("SELECT DISTINCT change_key FROM batch"));
  expect(query).toBeDefined();
  if (!query) return;
  const plan = db
    .prepare<[string], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
    .all("thr-batch");
  expect(plan.map((step) => step.detail).join("\n")).toMatch(
    /SEARCH batch USING INDEX batch_by_thread/,
  );
});

test("upgrading drops review_run and removes bb review findings while preserving reader comments", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  const beforeReviewRemoval = MIGRATIONS.indexOf("DROP TABLE IF EXISTS review_run");
  bb.storage.migrate(db, MIGRATIONS.slice(0, beforeReviewRemoval));
  const key = "gh:acme/api:acme:feat" as ChangeKey;
  db.prepare(
    `INSERT INTO review_run (thread_id, change_key, started_at, json) VALUES (?, ?, ?, ?)`,
  ).run(
    "thr-rev",
    key,
    1,
    JSON.stringify({
      threadId: "thr-rev",
      head: "abc",
      state: "reported",
      startedAt: 1,
      summary: null,
      findings: 1,
    }),
  );
  const putFinding = db.prepare(
    `INSERT INTO finding (change_key, id, thread_id, json) VALUES (?, ?, ?, ?)`,
  );
  putFinding.run(
    key,
    "bb:thr-rev:1",
    "thr-rev",
    JSON.stringify({
      id: "bb:thr-rev:1",
      origin: { kind: "bb", threadId: "thr-rev" },
      priority: 1,
      title: "Old finding",
      body: "Body",
      anchor: { path: "a.ts", line: 1, startLine: null, side: "RIGHT", head: "abc1234" },
      state: "open",
      url: null,
      createdAt: "2026-12-01T00:00:00Z",
      replies: [],
    }),
  );
  putFinding.run(
    key,
    "you:d-1",
    "",
    JSON.stringify({
      id: "you:d-1",
      origin: { kind: "reader", author: "scott", threadId: "thr-1" },
      priority: null,
      title: null,
      body: "Keep this comment",
      anchor: { path: "a.ts", line: 2, startLine: null, side: "RIGHT", head: "abc1234" },
      state: "open",
      url: null,
      createdAt: "2026-12-01T00:00:00Z",
      replies: [],
    }),
  );
  db.prepare(`INSERT INTO selection (change_key, item_id) VALUES (?, ?)`).run(key, "bb:thr-rev:1");
  db.prepare(`INSERT INTO selection (change_key, item_id) VALUES (?, ?)`).run(key, "you:d-1");
  db.prepare(`INSERT INTO dismissed (change_key, item_id) VALUES (?, ?)`).run(key, "bb:thr-rev:1");
  db.prepare(`INSERT INTO dismissed (change_key, item_id) VALUES (?, ?)`).run(key, "you:d-2");

  const store = openStore(bb);
  expect(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'review_run'`).get(),
  ).toBeUndefined();
  expect(store.findings(key).map((item) => item.id)).toEqual(["you:d-1"]);
  expect(store.selected(key)).toEqual(["you:d-1"]);
  expect([...store.dismissed(key)]).toEqual(["you:d-2"]);
});

test("upgrading says which stored checkouts are on a leftover GitButler branch, dropping only their reads", () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  onTestFinished(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  const before = MIGRATIONS.findIndex((sql) => sql.includes("ADD COLUMN gone"));
  expect(before).toBeGreaterThan(0);
  bb.storage.migrate(db, MIGRATIONS.slice(0, before));
  const put = db.prepare(`INSERT INTO local_facet (host_id, path, json) VALUES (?, ?, ?)`);
  const value = (checkedOut: string, path: string) => ({
    provider: "git",
    path,
    commonDir: `${path}/.git`,
    checkedOut,
    github: null,
    // A file name that quotes the key is not the key.
    uncommitted: [{ path: '"checkedOut":"gitbutler/workspace"', kind: "added" }],
    moreUncommitted: 0,
    conflicted: [],
    stacks: [],
    target: null,
  });
  for (const [path, branch] of [
    ["/left", "gitbutler/workspace"],
    ["/own", "scott/gitbutler"],
  ] as const)
    put.run(
      "host-a",
      path,
      JSON.stringify({ read: { at: 1, value: value(branch, path) }, problem: null }),
    );
  const store = openStore(bb);
  expect(store.local("host-a", "/left").read).toBeNull();
  expect(store.gone("host-a", "/left")).toBe("gitbutler");
  expect(store.gone("host-a", "/own")).toBeNull();
  expect(store.local("host-a", "/own").read?.value.checkedOut).toBe("scott/gitbutler");
});
