import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { activeTasksTag, crewTag } from "../contract/rpc.ts";
import { createIssues } from "./issues.ts";
import { TrackerError } from "./tracker.ts";
import { MIGRATIONS, NOTICE, openStore } from "./store.ts";
import { captainHost, newCaptain, type CaptainHost } from "./test-host.ts";

/** Repros from BBP-169 review round 1, one per finding. */

const HEAD = "d".repeat(40);
const ISSUE_TABLES = ["issue_threads", "issue_verdicts", "crew_reports"];
const FIRST_ISSUE_MIGRATION = MIGRATIONS.findIndex((sql) =>
  sql.startsWith("CREATE TABLE issue_threads"),
);

async function reviewHost() {
  const host = await captainHost();
  host.setNow(1_000);
  const captainId = await newCaptain(host);
  const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
  return { host, captainId, as };
}

/** Put the store back at the schema before the issue tables, then reload so it migrates and backfills. */
async function upgradeFromMain(host: CaptainHost, before?: () => void): Promise<void> {
  const db = host.bb.storage.database();
  for (const table of ISSUE_TABLES) db.exec(`DROP TABLE ${table}`);
  db.prepare("DELETE FROM _bb_migrations WHERE id >= ?").run(FIRST_ISSUE_MIGRATION);
  db.prepare("DELETE FROM notices WHERE key = ?").run(NOTICE.issueBackfill);
  before?.();
  await host.reload();
}

type Listing = { tasks: { key: string; ready: boolean }[] };
const readyOf = async (host: CaptainHost, captainId: string) =>
  Object.fromEntries(
    ((await host.callRpc("tasks", { captainId })) as Listing).tasks.map((task) => [
      task.key,
      task.ready,
    ]),
  );

describe("H1: a backfill that failed while Tasks loaded recovers on its own", () => {
  test("Tasks back a moment later: the backfill retries without a reader, and refreshes watched reads", async () => {
    const { host, captainId, as } = await reviewHost();
    host.addTask("BBPLUGINS-1", { status: "todo" });
    expect((await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"])).exitCode).toBe(0);
    host.tasks.down = true;
    await upgradeFromMain(host);
    await host.server.issuesReady;
    expect(host.server.store.issueBackfilled()).toBe(false);
    host.tasks.down = false;
    const invalidations = () => host.rpcInvalidations().flat();
    const seen = invalidations().length;

    // No reader and no clock change: the retry is the backfill's own.
    await vi.waitFor(() => expect(host.server.store.issueBackfilled()).toBe(true), {
      timeout: 4_000,
      interval: 50,
    });
    await vi.waitFor(() =>
      expect(invalidations().slice(seen)).toEqual(
        expect.arrayContaining([crewTag(captainId), activeTasksTag(captainId)]),
      ),
    );
    expect((await as(["status", "--json"])).exitCode).toBe(0);
  });

  test("a reload while the backfill waits on Tasks never rejects issuesReady", async () => {
    const { host, as } = await reviewHost();
    host.addTask("BBPLUGINS-1", { status: "todo" });
    expect((await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"])).exitCode).toBe(0);
    let release = () => {};
    host.crewSnapshotHold.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await upgradeFromMain(host);
    const pending = host.server.issuesReady;
    await host.reload();
    host.crewSnapshotHold.gate = null;
    release();
    await expect(pending).resolves.toBeUndefined();
  });
});

describe("H2: Captain's store is the one source of verdicts", () => {
  test("a verdict Tasks cannot take is still recorded, shown, and mirrored to Tasks on the next pass", async () => {
    const { host, captainId, as } = await reviewHost();
    const task = host.addTask("BBPLUGINS-1", { status: "todo" });
    expect((await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"])).exitCode).toBe(0);
    host.tasks.failing.add("setField");
    const verdict = await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD]);
    expect(verdict.exitCode, verdict.stdout).toBe(0);
    expect(task.fields.has("review")).toBe(false);
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-1": true });

    host.tasks.failing.delete("setField");
    await host.server.check.pass();
    expect(task.fields.get("review")).toMatchObject({ value: "passed", head: HEAD });
  });

  test("status follows the store when Tasks' field says otherwise", async () => {
    const { host, captainId, as } = await reviewHost();
    const task = host.addTask("BBPLUGINS-1", { status: "todo" });
    expect((await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"])).exitCode).toBe(0);
    expect(
      (await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD])).exitCode,
    ).toBe(0);
    task.fields.set("review", {
      value: "findings",
      head: null,
      writtenAt: new Date(9_000).toISOString(),
    });

    const status = JSON.parse((await as(["status", "--json"])).stdout) as {
      rows: { state: string; head: string | null }[];
    };
    expect(status.rows).toContainEqual(expect.objectContaining({ state: "ready", head: HEAD }));
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-1": true });
  });

  test("an upgrade with the owner backfill still pending keeps verdicts of tasks it infers, triage included", async () => {
    const { host, captainId } = await reviewHost();
    const written = new Date(500).toISOString();
    host.addTask("BBPLUGINS-2", {
      status: "in_review",
      description: "You are a crew thread for the Plugins Captain.\n\nNo code.",
      fields: new Map([
        ["review", { value: "skipped", head: null, writtenAt: written }],
        ["triage", { value: "reproduced", head: null, writtenAt: written }],
      ]),
    });
    await upgradeFromMain(host, () => {
      const db = host.bb.storage.database();
      db.prepare("DELETE FROM task_owners").run();
      db.prepare("DELETE FROM notices WHERE key = ?").run(NOTICE.ownerBackfill);
    });
    await host.server.issuesReady;
    await host.server.ownersReady;
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-2": true });
    const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-2")!;
    expect(
      host.server.store
        .verdictsOf([task.id])
        .get(task.id)
        ?.map((v) => v.field),
    ).toEqual(["review", "triage"]);
  });

  test("an upgrade backfills owned tasks no crew thread is on, through getTaskFields", async () => {
    const { host, captainId } = await reviewHost();
    const task = host.addTask("BBPLUGINS-3", {
      status: "in_review",
      fields: new Map([
        ["review", { value: "passed", head: HEAD, writtenAt: new Date(600).toISOString() }],
      ]),
    });
    host.server.store.recordTaskOwner({
      captainId,
      taskId: task.id,
      taskKey: task.key,
      source: "created",
      at: 0,
    });
    const before = host.tasks.calls.filter((call) => call.method === "taskFields").length;
    await upgradeFromMain(host);
    await host.server.issuesReady;
    expect(host.tasks.calls.filter((call) => call.method === "taskFields").length).toBeGreaterThan(
      before,
    );
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-3": true });
  });

  test("claim carries the claimed task's verdict across", async () => {
    const { host, captainId, as } = await reviewHost();
    host.addTask("BBPLUGINS-4", {
      status: "in_review",
      fields: new Map([
        ["review", { value: "passed", head: HEAD, writtenAt: new Date(700).toISOString() }],
      ]),
    });
    expect((await as(["claim", "BBPLUGINS-4"])).exitCode).toBe(0);
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-4": true });
  });
});

describe("M3: bindings follow the latest write", () => {
  test("a read captured before a re-bind does not revert it, and the re-bind resets live status and rung", async () => {
    const { host, captainId, as } = await reviewHost();
    const task = host.addTask("BBPLUGINS-1", { status: "todo" });
    host.addThread({ id: "thr_side", status: "idle", parentThreadId: captainId });
    host.attach(task.id, "thr_side", "Captain Implement · 2");
    host.tasks.taskThreads[0]!.liveStatus = "completed";
    await host.server.issues.read(["thr_side"]);
    expect(host.server.store.issueThreadsOf(["thr_side"])[0]).toMatchObject({ rung: 2 });

    let release = () => {};
    host.crewSnapshotHold.afterCapture = new Promise<void>((resolve) => {
      release = resolve;
    });
    const snapshots = () =>
      host.tasks.calls.filter((call) => call.method === "crewSnapshot").length;
    const before = snapshots();
    const pending = host.server.issues.read(["thr_side"]);
    await vi.waitFor(() => expect(snapshots()).toBe(before + 1));
    // Only that read is held; the dispatch's own crew read runs.
    host.crewSnapshotHold.afterCapture = null;
    const adopt = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Review",
      "--thread",
      "thr_side",
      "--json",
    ]);
    release();
    await pending;
    expect(adopt.exitCode, adopt.stdout).toBe(0);
    expect(host.server.store.issueThreadsOf(["thr_side"])).toEqual([
      expect.objectContaining({
        presetName: "Review",
        role: "review",
        rung: null,
        liveStatus: null,
      }),
    ]);
  });

  test("a child the check adopts as crew gets its Captain on the binding", async () => {
    const { host, captainId } = await reviewHost();
    const task = host.addTask("BBPLUGINS-1", { status: "in_progress" });
    host.addThread({ id: "thr_lost", parentThreadId: captainId, status: "idle", createdAt: 500 });
    host.attach(task.id, "thr_lost", "Review");
    await host.server.check.pass();
    await host.server.issues.read(["thr_lost"]);
    expect(host.server.store.issueThreadsOf(["thr_lost"])).toEqual([
      expect.objectContaining({ captainId, role: "review" }),
    ]);
  });
});

describe("M4: first lines never stall or throw", () => {
  test("a comment read that never answers ends the pass at its deadline", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
    onTestFinished(() => harness.lifecycle.dispose());
    const store = openStore(bb);
    for (const [index, taskId] of ["task_1", "task_2"].entries()) {
      store.mirrorReport(
        {
          commentId: `c${index}`,
          threadId: "thr_crew",
          taskId,
          taskKey: `BBP-${index}`,
          createdAt: index,
          notify: true,
          delivery: { state: "delivered" },
        },
        1,
      );
    }
    const listComments = vi.fn(() => new Promise<never>(() => undefined));
    const issues = createIssues({
      bb,
      store,
      tasks: { crewSnapshot: async () => [] },
      tracker: { getTaskFields: async () => new Map(), listComments, setField: async () => null },
      now: () => 0,
      firstLineDeadlineMs: 50,
    } as never);
    await expect(issues.fillFirstLines()).resolves.toBeUndefined();
    expect(listComments).toHaveBeenCalledTimes(1);
  });
});

describe("M5: issue table reads use their indexes", () => {
  test("every SELECT the store prepares on the issue tables plans with no table scan and no temp b-tree", () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
    onTestFinished(() => harness.lifecycle.dispose());
    const db = bb.storage.database();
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
    expect(selects.length).toBeGreaterThanOrEqual(6);
    const plans = selects.map((sql) => ({
      sql,
      plan: db
        .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array.from({ length: sql.split("?").length - 1 }, () => "[]"))
        .map((row) => row.detail),
    }));
    // A partial index holds only the rows its query wants, so walking it is no table scan.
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
      // `json_each` is the bound id list itself, not a table.
      if (scan === null || scan[1] === "json_each") return false;
      return scan[2] === undefined || !partial.has(scan[2]);
    };
    expect(partial).toEqual(new Set(["issue_verdicts_unmirrored", "crew_reports_unread"]));
    for (const { sql, plan } of plans) {
      expect(plan.filter(scans), sql).toEqual([]);
    }
  });
});

describe("M6: an unchanged crew read writes nothing and prepares little", () => {
  test("the second read of the same crew prepares a constant number of statements", async () => {
    const { host, captainId } = await reviewHost();
    const ids: string[] = [];
    for (let index = 1; index <= 12; index += 1) {
      const task = host.addTask(`BBPLUGINS-${index}`, { status: "todo" });
      const id = `thr_c${index}`;
      host.addThread({ id, parentThreadId: captainId, status: "idle" });
      host.attach(task.id, id, "Captain Implement · 1");
      host.report(task.key, id, "Final: done");
      ids.push(id);
    }
    await host.server.issues.read(ids);
    const db = host.bb.storage.database();
    const prepare = vi.spyOn(db, "prepare");
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    prepare.mockClear();
    await host.server.issues.read(ids);
    const prepared = prepare.mock.calls.length;
    prepare.mockRestore();
    expect(changes()).toBe(before);
    expect(prepared).toBeLessThanOrEqual(4);
  });
});

describe("round 1 follow-ups: a backfill fills gaps and never replaces Captain's verdict", () => {
  test("a copy Tasks stamped later does not move the recorded written time", async () => {
    const { host, as } = await reviewHost();
    const task = host.addTask("BBPLUGINS-1", { status: "todo" });
    expect((await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"])).exitCode).toBe(0);
    host.tasks.failing.add("setField");
    host.setNow(3_000);
    expect(
      (await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD])).exitCode,
    ).toBe(0);
    host.tasks.failing.delete("setField");
    host.setNow(4_000);
    await host.server.check.pass();
    expect(task.fields.get("review")?.writtenAt).toBe(new Date(4_000).toISOString());
    expect((await as(["claim", "BBPLUGINS-1"])).exitCode).toBe(0);
    expect(host.server.store.verdictsOf([task.id]).get(task.id)?.[0]?.writtenAt).toBe(
      new Date(3_000).toISOString(),
    );
  });

  test("a later Tasks field that disagrees does not replace the store's verdict on claim", async () => {
    const { host, captainId, as } = await reviewHost();
    const task = host.addTask("BBPLUGINS-1", { status: "todo" });
    expect((await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"])).exitCode).toBe(0);
    expect(
      (await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD])).exitCode,
    ).toBe(0);
    task.fields.set("review", {
      value: "findings",
      head: null,
      writtenAt: new Date(9_000).toISOString(),
    });
    expect((await as(["claim", "BBPLUGINS-1"])).exitCode).toBe(0);
    expect(host.server.store.verdictsOf([task.id]).get(task.id)?.[0]).toMatchObject({
      value: "passed",
      head: HEAD,
    });
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-1": true });
  });

  test("owners placed by a run that fails later still get their verdicts", async () => {
    const { host, captainId } = await reviewHost();
    const written = new Date(500).toISOString();
    const placed = host.addTask("BBPLUGINS-2", {
      status: "in_review",
      description: "You are a crew thread for the Plugins Captain.\n\nNo code.",
      fields: new Map([["review", { value: "skipped", head: null, writtenAt: written }]]),
    });
    // Nothing places this one but its comments, which cannot be read.
    host.addTask("BBPLUGINS-3", { status: "todo" });
    host.tasks.failing.add("listComments");
    await upgradeFromMain(host, () => {
      const db = host.bb.storage.database();
      db.prepare("DELETE FROM task_owners").run();
      db.prepare("DELETE FROM notices WHERE key = ?").run(NOTICE.ownerBackfill);
    });
    await host.server.issuesReady;
    await host.server.ownersReady;
    expect(host.server.store.taskOwnerBackfilled()).toBe(false);
    expect(host.server.store.ownedTaskIds(captainId).has(placed.id)).toBe(true);
    expect(
      host.server.store
        .verdictsOf([placed.id])
        .get(placed.id)
        ?.map((v) => v.value),
    ).toEqual(["skipped"]);
  });
});

describe("round 1 follow-ups: one refused copy does not hold back the rest", () => {
  test("mirrorPending skips a verdict Tasks refuses and copies the next", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
    onTestFinished(() => harness.lifecycle.dispose());
    const store = openStore(bb);
    for (const [at, taskId] of [
      [1, "task_gone"],
      [2, "task_ok"],
    ] as const) {
      store.putVerdict(
        {
          taskId,
          taskKey: taskId,
          field: "review",
          value: "passed",
          head: HEAD,
          writtenAt: new Date(at).toISOString(),
        },
        at,
      );
    }
    const setField = vi.fn(async (input: { taskId: string }) => {
      if (input.taskId === "task_gone") {
        throw new TrackerError("task_not_found", { cause: null, timedOut: false });
      }
      return null;
    });
    const issues = createIssues({
      bb,
      store,
      tasks: { crewSnapshot: async () => [] },
      tracker: { getTaskFields: async () => new Map(), listComments: async () => [], setField },
      fields: { ensure: async () => undefined },
      now: () => 10,
    } as never);
    await issues.mirrorPending();
    expect(store.unmirroredVerdicts(10).map((v) => v.taskId)).toEqual(["task_gone"]);
    expect(issues.owesMirrors()).toBe(true);
  });

  test("a check pass with an owed copy counts as busy, so the next pass comes soon", async () => {
    const { host, as } = await reviewHost();
    host.addTask("BBPLUGINS-1", { status: "todo" });
    // No crew, so nothing but the owed copy keeps the pass busy.
    expect((await as(["claim", "BBPLUGINS-1"])).exitCode).toBe(0);
    expect((await host.server.check.pass()).busy).toBe(false);
    host.tasks.failing.add("setField");
    expect(
      (await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD])).exitCode,
    ).toBe(0);
    expect((await host.server.check.pass()).busy).toBe(true);
    host.tasks.failing.delete("setField");
    await host.server.check.pass();
    expect(host.server.store.unmirroredVerdicts(10)).toEqual([]);
  });
});
