import { createHash } from "node:crypto";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { ROUTINES_PER_CAPTAIN } from "../contract/routines.ts";
import { Refusal } from "./output.ts";
import plugin from "./server.ts";
import { MIGRATIONS, openStore } from "./store.ts";
import { captainHost, captainSession, expectUsesIndex } from "../../test/test-host.ts";

type Store = ReturnType<typeof openStore>;

function rawHost() {
  const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
  onTestFinished(() => harness.lifecycle.dispose());
  return { bb, db: bb.storage.database() };
}

const openShipAsk = (
  store: Store,
  patch: Partial<Parameters<Store["openAsk"]>[0]> & { askedAt: number },
) =>
  store.openAsk({
    captainId: "thr_c",
    taskKey: "BBP-1",
    kind: "ship",
    head: "a".repeat(40),
    verdict: "passed",
    shipPath: "pr",
    text: "Ship BBP-1",
    detail: "Review passed.",
    options: ["Ship", "Hold"],
    ...patch,
  });

const recordRun = (
  store: Store,
  routineId: string,
  at: number,
  patch: Partial<Parameters<Store["recordRoutineRun"]>[0]> = {},
) =>
  store.recordRoutineRun({
    routineId,
    trigger: "schedule",
    status: "sent",
    reason: null,
    at,
    ...patch,
  });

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
  expect(applied.map((row) => row.id)).toEqual(MIGRATIONS.map((_, index) => index));
  expect(again.captain(captainId)).toMatchObject({
    name: "Plugins",
    archivedAt: null,
    repos: [{ bbProjectId: "proj_plugins", tasksProjectKey: "BBPLUGINS" }],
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
  const liveOrder = [routineRunId, routineRunIndex, answerer, ...tail];

  test("ask head, verdict, backfill, ship_data, ship_path and message_seq follow task_owners, then the issue tables", () => {
    expect(taskOwners).toMatch(/^CREATE TABLE task_owners \(/u);
    expect(askBackfill).toMatch(/^UPDATE asks\b/u);
    expect(MIGRATIONS.length).toBe(firstDivergentSlot + mainOrder.length);
  });

  test.each<[string, readonly string[] | null, readonly string[]]>([
    ["fresh", null, mainOrder],
    ["main after #238", [answerer], mainOrder],
    ["main before task_owners", mainOrder.slice(0, 3), mainOrder],
    ["main before ask head/verdict", mainOrder.slice(0, 4), mainOrder],
    ["live recovery", liveOrder.slice(0, 3), liveOrder],
    ["live before ask head/verdict", liveOrder.slice(0, 4), liveOrder],
    ["routines before recovery", [routineRunId, routineRunIndex], liveOrder],
  ])(
    "%s preserves migration slots, asks, routine runs and adoptions, and ends with ask head/verdict",
    (_name, deployed, expected) => {
      const { bb, db } = rawHost();
      const ledger = () =>
        db.prepare("SELECT id, statement_hash FROM _bb_migrations ORDER BY id").all();
      let before: unknown[] = [];
      if (deployed !== null) {
        bb.storage.migrate(db, [...MIGRATIONS.slice(0, firstDivergentSlot), ...deployed]);
        before = ledger();
        db.exec(
          "INSERT INTO routine_runs (routine_id, trigger, status, at) VALUES ('r1', 'test', 'sent', 2);",
        );
        if (deployed.includes(routineRunId)) {
          db.exec("UPDATE routine_runs SET automation_run_id = 'arun_old' WHERE routine_id = 'r1'");
        }
        if (deployed.includes(answerer)) {
          db.exec(`
            INSERT INTO asks (id, captain_id, kind, text, detail, asked_at, answer, answered_by)
            VALUES ('a1', 'thr_captain', 'decision', 'Continue?', '', 1, 'Yes', 'user');
            CREATE TABLE pending_adoptions (
              thread_id TEXT PRIMARY KEY, captain_id TEXT NOT NULL, task_key TEXT NOT NULL, task_id TEXT
            );
            INSERT INTO pending_adoptions VALUES ('thr_old', 'thr_captain', 'BBP-1', 'task_1');
          `);
        }
      }

      const store = openStore(bb);
      const upgraded = ledger();
      expect(upgraded.slice(0, before.length)).toEqual(before);
      expect(upgraded.slice(firstDivergentSlot, firstDivergentSlot + expected.length)).toEqual(
        expected.map((sql, index) => ({
          id: firstDivergentSlot + index,
          statement_hash: createHash("sha256").update(sql).digest("hex"),
        })),
      );
      if (deployed !== null) {
        expect(store.routineRuns("r1")).toMatchObject([{ at: 2, status: "sent" }]);
        if (deployed.includes(routineRunId)) {
          expect(store.routineTestResult("r1", "arun_old")).toMatchObject({
            at: 2,
            status: "sent",
          });
        }
        if (deployed.includes(answerer)) {
          expect(store.ask("a1")).toMatchObject({
            answer: "Yes",
            answeredBy: "user",
            head: null,
            verdict: null,
          });
          expect(store.pendingAdoption("thr_old", "thr_captain")).toEqual({
            taskId: "task_1",
            taskKey: "BBP-1",
          });
        }
      }

      const head = "a".repeat(40);
      const ask = openShipAsk(store, {
        captainId: "thr_captain",
        taskKey: "BBP-2",
        text: "Ship BBP-2",
        detail: "",
        askedAt: 4,
      });
      expect(store.answerAsk(ask.id, "Yes", "captain", 5)).toBe(true);
      const run = recordRun(store, "r1", 6, { automationRunId: "arun_new", trigger: "test" });
      store.beginAdoption("thr_new", "thr_captain", { key: "BBP-2", id: "task_2" });
      store.recordTaskOwner({
        captainId: "thr_captain",
        taskId: "task_3",
        taskKey: "BBP-3",
        source: "created",
        at: 7,
      });

      const reopened = openStore(bb);
      expect(ledger()).toEqual(upgraded);
      expect(reopened.ask(ask.id)).toMatchObject({
        answer: "Yes",
        answeredBy: "captain",
        head,
        verdict: "passed",
      });
      expect(reopened.routineTestResult("r1", "arun_new")).toEqual(run);
      expect(reopened.pendingAdoption("thr_new", "thr_captain")).toEqual({
        taskId: "task_2",
        taskKey: "BBP-2",
      });
      expect(reopened.ownedTaskIds("thr_captain")).toEqual(new Set(["task_3"]));
    },
  );

  test("backfills head and verdict only for legacy ship asks with a full 40-hex Review passed/skipped prefix", () => {
    const { bb, db } = rawHost();
    // Migrate up to `task_owners`, right before the head/verdict/backfill/ship migrations.
    bb.storage.migrate(
      db,
      MIGRATIONS.slice(0, MIGRATIONS.indexOf("ALTER TABLE asks ADD COLUMN head TEXT")),
    );
    const lower = "a".repeat(40);
    const skippedSha = "b".repeat(40);
    const upper = "AB".repeat(20);
    const rows: [string, string, string, string | null, string | null][] = [
      ["a1", "ship", `Review passed at ${lower}. Ship lets the Captain ship it.`, lower, "passed"],
      ["a2", "ship", `Review skipped at ${skippedSha}. Docs only.`, skippedSha, "skipped"],
      [
        "a3",
        "ship",
        `Review passed at ${upper}. Direct ship to main.`,
        upper.toLowerCase(),
        "passed",
      ],
      ["a4", "ship", "Review passed at 97408a317. Short sha.", null, null],
      ["a5", "ship", `Review findings at ${lower}. Other verdict word.`, null, null],
      [
        "a6",
        "decision",
        `Review passed at ${lower}. Non-ship ask with matching prose.`,
        null,
        null,
      ],
      ["a7", "ship", `Review passed at ${lower}a. 41-char sha.`, null, null],
      ["a8", "ship", `Review passed at ${lower} missing dot`, null, null],
    ];
    const insert = db.prepare(
      `INSERT INTO asks (id, captain_id, task_key, kind, text, detail, asked_at, answer, answered_by)
       VALUES (?, 'thr_captain', 'BBP-1', ?, 'Ship BBP-1', ?, 1, NULL, NULL)`,
    );
    for (const [id, kind, detail] of rows) insert.run(id, kind, detail);

    const store = openStore(bb);
    for (const [id, , , head, verdict] of rows) {
      expect(store.ask(id), id).toMatchObject({ head, verdict });
    }
  });
});

test("answerAsk records answer and optional delivery atomically only while unanswered", async () => {
  const {
    server: { store },
  } = await captainHost();
  const open = openShipAsk(store, { askedAt: 1 });
  const answered = openShipAsk(store, { head: "b".repeat(40), shipPath: "direct", askedAt: 2 });

  expect(store.answerAsk(open.id, "Superseded", "captain", 10, { delivered: true })).toBe(true);
  expect(store.ask(open.id)).toMatchObject({
    answer: "Superseded",
    answeredBy: "captain",
    answeredAt: 10,
    answerDeliveredAt: 10,
  });
  expect(store.answerAsk(answered.id, "Ship", "user", 20)).toBe(true);
  expect(store.answerAsk(answered.id, "Superseded", "captain", 30, { delivered: true })).toBe(
    false,
  );
  expect(store.ask(answered.id)).toMatchObject({
    answer: "Ship",
    answeredBy: "user",
    answeredAt: 20,
    answerDeliveredAt: null,
  });
});

describe("routines", () => {
  async function routineStore() {
    const host = await captainHost();
    const { store } = host.server;
    const add = (name: string, captainId = "thr_a", at = 1) =>
      store.createRoutine({
        name,
        instruction: "Sweep the crew",
        schedule: { cron: "0 9 * * 1-5", timezone: "UTC" },
        captainId,
        at,
      });
    const record = (
      routineId: string,
      at: number,
      patch?: Partial<Parameters<Store["recordRoutineRun"]>[0]>,
    ) => recordRun(store, routineId, at, patch);
    return { host, store, add, record };
  }

  test("create, read, update, delete, unique names per Captain, and cap of 20 routines; ids are never reused", async () => {
    const { store, add } = await routineStore();
    expect([add("Sweep", "thr_a", 10).id, add("Digest", "thr_a", 11).id]).toEqual(["r1", "r2"]);
    expect(store.routine("R1")).toMatchObject({ name: "Sweep", automationId: null });
    expect(store.findRoutine("thr_a", "digest")?.id).toBe("r2");
    expect(store.findRoutine("thr_b", "digest")).toBeNull();

    expect(
      store.updateRoutine("r1", { name: "Sweep crew", automationId: "auto_1" }, 20),
    ).toMatchObject({ name: "Sweep crew", automationId: "auto_1", updatedAt: 20 });

    store.deleteRoutine("r2");
    expect(store.routine("r2")).toBeNull();
    const again = add("Again", "thr_a", 12);
    expect(again.id).toBe("r3");
    expect(store.routinesOf("thr_a").map((r) => r.id)).toEqual(["r1", "r3"]);

    expect(() => add("SWEEP CREW", "thr_a", 13)).toThrow(Refusal);
    add("Sweep crew", "thr_b", 13);
    expect(() => store.updateRoutine(again.id, { name: "sweep crew" }, 14)).toThrow(
      /already named/,
    );

    for (let i = 2; i < ROUTINES_PER_CAPTAIN; i += 1) add(`R ${i}`, "thr_a", 20 + i);
    expect(() => add("One more", "thr_a", 99)).toThrow(/at most 20 routines/);
  });

  test("runs keep the newest 20 with ID tie-breaking, outliving timestamps, and delete with their routine", async () => {
    const { store, add, record } = await routineStore();
    const r1 = add("Sweep");
    for (let at = 1; at <= 25; at += 1) {
      record(r1.id, at, { trigger: at === 25 ? "test" : "schedule" });
    }
    const runs1 = store.routineRuns(r1.id);
    expect(runs1).toHaveLength(20);
    expect(runs1[0]).toMatchObject({ at: 25, trigger: "test" });
    expect(runs1.at(-1)?.at).toBe(6);
    expect(store.routine(r1.id)?.deliveredAt).toBe(24);
    store.deleteRoutine(r1.id);
    expect(store.routineRuns(r1.id)).toEqual([]);

    const r2 = add("TieBreak");
    for (let at = 10; at < 30; at += 1) record(r2.id, at);
    const tied = record(r2.id, 29);
    const late = record(r2.id, 9);
    const runs2 = store.routineRuns(r2.id);
    expect(runs2).toHaveLength(20);
    expect(runs2[0]?.id).toBe(tied.id);
    expect(runs2[1]).toMatchObject({ at: 29, id: tied.id - 1 });
    expect(runs2.at(-1)?.at).toBe(11);
    expect(runs2.some((run) => run.id === late.id)).toBe(false);

    const r3 = add("Timestamps");
    record(r3.id, 5);
    for (let at = 6; at < 40; at += 1) record(r3.id, at, { status: "skipped" });
    record(r3.id, 50, { trigger: "test" });
    expect(store.routineRuns(r3.id).some((run) => run.at === 5)).toBe(false);
    expect(store.routine(r3.id)).toMatchObject({ firedAt: 39, deliveredAt: 5 });
  });

  test("retire, test-run claim, cleanup dedupe, and latest-run index lookup (finding 19)", async () => {
    const { host, store, add } = await routineStore();
    const sql = "SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, id DESC LIMIT 1";
    expectUsesIndex(host, sql, ["r1"], "routine_runs_by_routine");
    const plan = host.bb.storage.database().prepare(`EXPLAIN QUERY PLAN ${sql}`).all("r1") as {
      detail: string;
    }[];
    expect(plan.map((row) => row.detail).join(" ")).not.toContain("TEMP B-TREE");

    const routine = add("Sweep", "thr_a", 10);
    const key = store.retireRoutine(routine.id, { projectId: "p", automationId: "auto_1" }, 20);
    expect(store.routine(routine.id)).toBeNull();
    expect(store.cleanups()).toMatchObject([
      { key, kind: "delete", automationId: "auto_1", routineId: routine.id },
    ]);
    expect(store.deletePending(routine.id, "auto_1")).toBe(true);
    expect(store.deletePending(routine.id, "auto_2")).toBe(false);
    const bare = add("Digest", "thr_a", 30);
    expect(store.retireRoutine(bare.id, null, 40)).toBeNull();
    expect(store.routine(bare.id)).toBeNull();

    store.addTestRun("arun_1", "r1", 100);
    expect(store.takeTestRun("arun_1", 0)).toBe(true);
    expect(store.takeTestRun("arun_1", 0)).toBe(false);
    const cleanup = {
      kind: "delete" as const,
      projectId: "p",
      automationId: "auto_2",
      routineId: "r9",
    };
    store.addCleanup(cleanup, "down", 1);
    store.addCleanup(cleanup, "still down", 2);
    expect(
      store.cleanups().find((c) => c.kind === "delete" && c.automationId === "auto_2"),
    ).toMatchObject({ kind: "delete", automationId: "auto_2", lastError: "still down" });
  });
});

describe("issue tables", () => {
  const reportRow = (delivery: { state: string; reason?: string } | null, createdAt = 10) => ({
    commentId: "c1",
    threadId: "thr_crew",
    taskId: "task_1",
    taskKey: "BBP-1",
    createdAt,
    notify: true,
    delivery,
  });

  test("a data.db at the schema before them upgrades in place, keeps its rows, and reads the new tables", () => {
    const { bb, db } = rawHost();
    // Today's schema on main: every migration before the issue tables.
    bb.storage.migrate(
      db,
      MIGRATIONS.slice(
        0,
        MIGRATIONS.findIndex((sql) => sql.startsWith("CREATE TABLE issue_threads")),
      ),
    );
    db.exec(`
      INSERT INTO crew_roles (thread_id, captain_id, role, report_due_since, contract_sent)
      VALUES ('thr_crew', 'thr_captain', 'implement', 10, 1);
      INSERT INTO task_owners (captain_id, task_id, task_key, source, recorded_at)
      VALUES ('thr_captain', 'task_1', 'BBP-1', 'created', 5);
    `);
    const tables = () =>
      db
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('issue_threads', 'issue_verdicts', 'crew_reports') ORDER BY name",
        )
        .all()
        .map((row) => row.name);
    expect(tables()).toEqual([]);

    const store = openStore(bb);
    expect(tables()).toEqual(["crew_reports", "issue_threads", "issue_verdicts"]);
    expect(store.crewRole("thr_crew")).toMatchObject({ role: "implement", reportDueSince: 10 });
    expect(store.ownedTaskIds("thr_captain")).toEqual(new Set(["task_1"]));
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
    store.mirrorReport(reportRow({ state: "pending" }, 40), 41);

    const reopened = openStore(bb);
    expect(reopened.issueThreadsOf(["thr_crew"])).toEqual([binding]);
    expect(reopened.verdictsOf(["task_1"]).get("task_1")).toEqual([verdict]);
    expect(reopened.latestReports(["thr_crew"])).toMatchObject([
      {
        commentId: "c1",
        firstLine: null,
        notify: true,
        createdAt: 40,
        delivery: { state: "pending" },
      },
    ]);
  });

  test("a report's delivery transitions from null to pending and never moves back from delivered or undeliverable", () => {
    const { bb } = rawHost();
    const store = openStore(bb);
    const delivery = () => store.latestReports(["thr_crew"])[0]?.delivery;
    store.mirrorReport(reportRow(null), 1);
    store.mirrorReport(reportRow({ state: "pending" }), 2);
    expect(delivery()).toEqual({ state: "pending" });
    store.mirrorReport(reportRow({ state: "undeliverable", reason: "gave up" }), 3);
    expect(delivery()).toEqual({ state: "undeliverable", reason: "gave up" });
    store.mirrorReport(reportRow({ state: "pending" }), 4);
    expect(delivery()).toEqual({ state: "undeliverable", reason: "gave up" });
    expect(store.latestReports(["thr_crew"])).toHaveLength(1);
  });

  test("every SELECT the store prepares on the issue tables plans with no table scan and no temp b-tree", () => {
    const { bb, db } = rawHost();
    const prepare = vi.spyOn(db, "prepare");
    openStore(bb);
    const selects = [
      ...new Set(
        prepare.mock.calls
          .map(([sql]) => String(sql))
          .filter((sql) =>
            /^\s*SELECT\b[\s\S]*\bFROM (?:crew_reports|issue_threads|issue_verdicts)\b/u.test(sql),
          ),
      ),
    ];
    prepare.mockRestore();
    expect(selects.length).toBeGreaterThanOrEqual(4);
    const partial = new Set(
      db
        .prepare<[], { name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '% WHERE %'",
        )
        .all()
        .map((row) => row.name),
    );
    const scans = (detail: string) => {
      if (detail.includes("TEMP B-TREE")) return true;
      const scan = /^SCAN (\S+)(?: USING (?:COVERING )?INDEX (\S+))?/u.exec(detail);
      if (scan === null || scan[1] === "json_each") return false;
      return scan[2] === undefined || !partial.has(scan[2]);
    };
    for (const sql of selects) {
      const plan = db
        .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array.from({ length: sql.split("?").length - 1 }, () => "[]"))
        .map((row) => row.detail);
      expect(plan.filter(scans), sql).toEqual([]);
    }
  });
});

test("migration 55 preserves repo order, folders and legacy keys and constrains native bindings", () => {
  const { bb, db } = rawHost();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 55));
  db.prepare(
    "INSERT INTO captains(thread_id,name,home_project_id,created_at) VALUES ('thr_c','C','home',0),('thr_d','D','other',1)",
  ).run();
  db.prepare(
    "INSERT INTO captain_repos(rowid,captain_id,bb_project_id,tasks_project_key,folder_path,folder_source_id) VALUES (8,'thr_c','a','BBPLUGINS','/a','src'),(3,'thr_c','z','Z',NULL,NULL)",
  ).run();
  const store = openStore(bb, true);
  expect(store.allCaptains().map((c) => c.repos.map((r) => r.tasksProjectKey))).toEqual([
    ["Z", "BBPLUGINS"],
    [],
  ]);
  expect(db.prepare("SELECT rowid FROM captain_repos ORDER BY rowid").all()).toEqual([
    { rowid: 3 },
    { rowid: 8 },
  ]);
  expect(store.repoFolder("thr_c", "a")).toEqual({ path: "/a", sourceId: "src" });
  const repo = {
    bbProjectId: "new",
    tasksProjectKey: null,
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

test("56 preserves report high water, pending adoptions, fallback holds and legacy upserts", () => {
  const { bb, db } = rawHost();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 56));
  db.exec(`INSERT INTO crew_reports(id,thread_id,task_id,task_key,notify,created_at) VALUES(3,'thr_a','old','A-1',1,1),(88,'thr_a','old','A-1',1,1);
 DELETE FROM crew_reports WHERE id=88;
 DROP TABLE fallback_hold_recheck_owed;
 CREATE TABLE pending_adoptions(thread_id TEXT PRIMARY KEY,captain_id TEXT NOT NULL,task_key TEXT NOT NULL);
 INSERT INTO pending_adoptions VALUES('thr_a','thr_c','A-1');
 ALTER TABLE fallbacks ADD COLUMN held_seq INTEGER;
 ALTER TABLE fallbacks ADD COLUMN held_checked_at INTEGER;
 ALTER TABLE fallbacks ADD COLUMN hold_released INTEGER NOT NULL DEFAULT 0;
 INSERT INTO fallbacks(failed_thread_id,captain_id,task_id,task_key,role,from_rung,from_label,skipped,created_at,held_seq,held_checked_at,hold_released) VALUES('thr_a','thr_c','old','A-1','review',1,'x','[]',1,5,6,1);`);
  const v1 = openStore(bb);
  expect(v1.pendingAdoption("thr_a", "thr_c")).toEqual({ taskId: null, taskKey: "A-1" });
  expect(v1.heldFallbacks(["thr_a"])).toMatchObject([
    { heldSeq: 5, heldCheckedAt: 6, holdReleased: true },
  ]);
  expect(v1.reportsOfTask("old")).toMatchObject([{ id: 3 }]);
  expect(
    v1.postReport({
      threadId: "thr_a",
      taskId: "old",
      taskKey: "A-1",
      commentId: "a",
      firstLine: "Ready",
      createdAt: 123,
      wake: null,
    }).id,
  ).toBe(89);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

test("slot 57 upgrades existing reports without inventing provenance", () => {
  const { bb, db } = rawHost();
  bb.storage.migrate(db, MIGRATIONS.slice(0, 57));
  db.exec(
    "INSERT INTO crew_reports(thread_id,task_id,task_key,notify,created_at) VALUES ('thr_old','task','KEY-1',0,1)",
  );
  const store = openStore(bb);
  expect(store.pendingIntents()).toEqual([]);
  expect(
    db.prepare("SELECT author_name,role,organization_id,team_id FROM crew_reports").get(),
  ).toEqual({ author_name: null, role: null, organization_id: null, team_id: null });
  expect(db.prepare("SELECT * FROM captain_comments").all()).toEqual([]);
});
