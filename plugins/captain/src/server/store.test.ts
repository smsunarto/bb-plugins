import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, onTestFinished, test } from "vite-plus/test";
import plugin from "./server.ts";
import { MIGRATIONS, openStore } from "./store.ts";
import { captainSession } from "../../test/test-host.ts";

function rawHost(slot?: number) {
  const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
  onTestFinished(() => harness.lifecycle.dispose());
  const db = bb.storage.database();
  if (slot !== undefined) bb.storage.migrate(db, MIGRATIONS.slice(0, slot));
  return { bb, db };
}

test("migrations apply once, a second open changes nothing, and rows survive a reload", async () => {
  const { host, captainId } = await captainSession();
  const role = {
    threadId: "thr_crew",
    captainId,
    role: "implement" as const,
    reportDueSince: 1_500,
    contractSent: false,
    rung: 2,
    baseBranch: "crew/x",
  };
  host.server.store.putCrewRole(role);
  openStore(host.bb);
  const reloaded = await host.harness.lifecycle.reload(plugin);
  // Reloaded outside `host.reload()`, so the test host cannot dispose it: its storage is ours to remove.
  onTestFinished(() => reloaded.harness.lifecycle.dispose());
  const again = openStore(reloaded.bb);
  const applied = reloaded.bb.storage
    .database()
    .prepare("SELECT id FROM _bb_migrations ORDER BY id")
    .all() as { id: number }[];
  expect(applied.map((r) => r.id)).toEqual(MIGRATIONS.map((_, i) => i));
  expect(again.captain(captainId)).toMatchObject({
    name: "Plugins",
    archivedAt: null,
    repos: [{ bbProjectId: "proj_plugins", linearTeamKey: "BBP" }],
  });
  expect(again.crewRole("thr_crew")).toEqual({ ...role, attachedAt: null });
  // The reloaded plugin rebuilt its registry from data.db: the crew still gets its role.
  const resolved = await reloaded.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: "thr_crew", parentThreadId: captainId } }),
  );
  expect(resolved.instructions).toContain("# Role: Implement");
});

describe("Captain storage migration histories", () => {
  // Pin the deployed statements and their slots independently of the production order.
  const firstDivergentSlot = 21;
  const answerer =
    "ALTER TABLE asks ADD COLUMN answered_by TEXT CHECK (answered_by IN ('user', 'captain'))";
  const routineRunId = "ALTER TABLE routine_runs ADD COLUMN automation_run_id TEXT";
  const routineRunIndex = `DROP INDEX routine_runs_by_routine;
   CREATE INDEX routine_runs_by_routine ON routine_runs (routine_id, at DESC, id DESC)`;
  const taskOwners = MIGRATIONS[firstDivergentSlot + 3] ?? "";
  const askBackfill = MIGRATIONS[firstDivergentSlot + 6] ?? "";
  // `issue_threads`, `issue_verdicts`, `crew_reports` and their indexes, after message_seq.
  const firstIssueSlot = MIGRATIONS.findIndex((sql) =>
    sql.startsWith("CREATE TABLE issue_threads"),
  );
  const tail = [
    taskOwners,
    "ALTER TABLE asks ADD COLUMN head TEXT",
    "ALTER TABLE asks ADD COLUMN verdict TEXT CHECK (verdict IN ('passed', 'skipped'))",
    askBackfill,
    "ALTER TABLE asks ADD COLUMN ship_data TEXT",
    "ALTER TABLE asks ADD COLUMN ship_path TEXT CHECK (ship_path IN ('pr', 'direct'))",
    "ALTER TABLE asks ADD COLUMN message_seq INTEGER",
    ...MIGRATIONS.slice(firstIssueSlot),
  ];
  const mainOrder = [answerer, routineRunId, routineRunIndex, ...tail];
  // Live: the routines branch ran at 21-22 before answered_by merged, which took 23.

  test("ask head, verdict, backfill, ship_data, ship_path and message_seq follow task_owners, then the issue tables", () => {
    expect(taskOwners).toMatch(/^CREATE TABLE task_owners \(/u);
    expect(askBackfill).toMatch(/^UPDATE asks\b/u);
    expect(MIGRATIONS.length).toBe(firstDivergentSlot + mainOrder.length);
  });

  test("backfills head and verdict only for legacy ship asks with a full 40-hex Review passed/skipped prefix", () => {
    // Migrate up to `task_owners`, right before the head/verdict/backfill/ship migrations.
    const { bb, db } = rawHost(MIGRATIONS.indexOf("ALTER TABLE asks ADD COLUMN head TEXT"));
    const [lo, skip, hi] = ["a".repeat(40), "b".repeat(40), "AB".repeat(20)];
    const rows: [string, string, string, string | null, string | null][] = [
      ["a1", "ship", `Review passed at ${lo}. Ship lets the Captain ship it.`, lo, "passed"],
      ["a2", "ship", `Review skipped at ${skip}. Docs only.`, skip, "skipped"],
      ["a3", "ship", `Review passed at ${hi}. Direct ship to main.`, hi.toLowerCase(), "passed"],
      ["a4", "ship", "Review passed at 97408a317. Short sha.", null, null],
      ["a5", "ship", `Review findings at ${lo}. Other verdict word.`, null, null],
      ["a6", "decision", `Review passed at ${lo}. Non-ship ask with matching prose.`, null, null],
      ["a7", "ship", `Review passed at ${lo}a. 41-char sha.`, null, null],
      ["a8", "ship", `Review passed at ${lo} missing dot`, null, null],
    ];
    const insert = db.prepare(
      `INSERT INTO asks (id, captain_id, task_key, kind, text, detail, asked_at, answer, answered_by)
       VALUES (?, 'thr_captain', 'BBP-1', ?, 'Ship BBP-1', ?, 1, NULL, NULL)`,
    );
    for (const [id, kind, detail] of rows) insert.run(id, kind, detail);
    openStore(bb);
    const saved = db.prepare("SELECT head, verdict FROM asks WHERE id = ?");
    for (const [id, , , head, verdict] of rows)
      expect(saved.get(id), id).toEqual({ head, verdict });
  });
});

describe("issue tables", () => {
  const sqliteNames = (db: ReturnType<typeof rawHost>["db"], where: string) =>
    db
      .prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE ${where}`)
      .all()
      .map((r) => r.name);

  test("a data.db at the schema before them upgrades in place, keeps its rows, and reads the new tables", () => {
    // Today's schema on main: every migration before the issue tables.
    const { bb, db } = rawHost(
      MIGRATIONS.findIndex((sql) => sql.startsWith("CREATE TABLE issue_threads")),
    );
    db.exec(`
      INSERT INTO crew_roles (thread_id, captain_id, role, report_due_since, contract_sent) VALUES ('thr_crew', 'thr_captain', 'implement', 10, 1);
      INSERT INTO task_owners (captain_id, task_id, task_key, source, recorded_at) VALUES ('thr_captain', 'task_1', 'BBP-1', 'created', 5);
    `);
    const tables = () =>
      sqliteNames(
        db,
        "type = 'table' AND name IN ('issue_threads', 'issue_verdicts', 'crew_reports') ORDER BY name",
      );
    expect(tables()).toEqual([]);

    const store = openStore(bb);
    expect(tables()).toEqual(["crew_reports", "issue_threads", "issue_verdicts"]);
    expect(store.crewRole("thr_crew")).toMatchObject({ role: "implement", reportDueSince: 10 });
    expect(db.prepare("SELECT task_id, task_key FROM task_owners").all()).toEqual([
      { task_id: "task_1", task_key: "BBP-1" },
    ]);
    expect(store.issueThreadsOf(["thr_crew"])).toEqual([]);
    expect(store.verdictsOf(["task_1"])).toEqual(new Map());
    expect(store.latestReports(["thr_crew"])).toEqual([]);

    const binding = {
      threadId: "thr_crew",
      taskId: "task_1",
      taskKey: "BBP-1",
      captainId: "thr_captain",
      role: "implement" as const,
      rung: 2,
      presetName: "Captain Implement · 2",
      liveStatus: null,
      source: "dispatch" as const,
      attachedAt: 20,
      updatedAt: 20,
    };
    const verdict = {
      taskId: "task_1",
      taskKey: "BBP-1",
      field: "review",
      value: "passed",
      head: "a".repeat(40),
      writtenAt: "2026-11-01T00:00:00.000Z",
    };
    store.bindIssueThread(binding);
    store.putVerdict(verdict, 30);
    store.postReport({
      threadId: "thr_crew",
      taskId: "task_1",
      taskKey: "BBP-1",
      commentId: "c1",
      firstLine: "Final: done",
      createdAt: 40,
      wake: { captainId: "thr_captain", text: "wake" },
    });

    const reopened = openStore(bb);
    expect(reopened.issueThreadsOf(["thr_crew"])).toEqual([{ ...binding, bbProjectId: null }]);
    expect(reopened.verdictsOf(["task_1"]).get("task_1")).toEqual([{ ...verdict, recordedAt: 30 }]);
    expect(reopened.latestReports(["thr_crew"])).toMatchObject([
      {
        commentId: "c1",
        firstLine: "Final: done",
        notify: true,
        createdAt: 40,
        delivery: { state: "pending" },
      },
    ]);
  });
});

test("migration 55 preserves repo order, folders and legacy keys and constrains native bindings", () => {
  const { bb, db } = rawHost(55);
  db.exec(`
    INSERT INTO captains(thread_id,name,home_project_id,created_at) VALUES ('thr_c','C','home',0),('thr_d','D','other',1);
    INSERT INTO captain_repos(rowid,captain_id,bb_project_id,tasks_project_key,folder_path,folder_source_id) VALUES (8,'thr_c','a','BBP','/a','src'),(3,'thr_c','z','Z',NULL,NULL);
  `);
  const store = openStore(bb);
  expect(store.liveCaptains().map((c) => c.repos.map((r) => r.bbProjectId))).toEqual([
    ["z", "a"],
    [],
  ]);
  expect(
    db.prepare("SELECT rowid, tasks_project_key AS key FROM captain_repos ORDER BY rowid").all(),
  ).toEqual([
    { rowid: 3, key: "Z" },
    { rowid: 8, key: "BBP" },
  ]);
  expect(store.repoFolder("thr_c", "a")).toEqual({ path: "/a", sourceId: "src" });
  const repo = {
    bbProjectId: "new",
    linearOrganizationId: "org",
    linearTeamId: "team",
    linearTeamKey: "BBP",
  };
  store.putRepo("thr_c", repo);
  expect(() =>
    store.putRepo("thr_c", { ...repo, bbProjectId: "bad", linearTeamKey: null }),
  ).toThrow(/CHECK/u);
  expect(() => store.putRepo("thr_c", { ...repo, bbProjectId: "bad" })).toThrow(/UNIQUE/u);
  store.putRepo("thr_d", repo);
  expect(store.captain("thr_d")?.repos).toEqual([repo]);
});
