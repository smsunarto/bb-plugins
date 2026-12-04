import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { createIssues } from "./issues.ts";
import { MIGRATIONS, NOTICE, openStore } from "./store.ts";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";
import { TrackerError } from "./tracker.ts";

/** Repros from BBP-169 review round 2, one block per finding. */

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const ISSUE_TABLES = ["issue_threads", "issue_verdicts", "crew_reports", "issue_verdicts_carried"];
const FIRST_ISSUE_MIGRATION = MIGRATIONS.findIndex((sql) =>
  sql.startsWith("CREATE TABLE issue_threads"),
);

async function roundHost(options: Parameters<typeof captainHost>[0] = {}) {
  const host = await captainHost(options);
  host.setNow(1_000);
  const captainId = await newCaptain(host);
  const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
  return { host, captainId, as };
}

/** Put the store back at the schema before the issue tables, then reload so it migrates and backfills. */
async function upgradeFromMain(host: CaptainHost, before?: () => void): Promise<void> {
  const db = host.bb.storage.database();
  for (const table of ISSUE_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
  // Only the issue tables' range: the BBP-292 columns after it stay applied.
  db.prepare("DELETE FROM _bb_migrations WHERE id >= ? AND id < ?").run(
    FIRST_ISSUE_MIGRATION,
    MIGRATIONS.findIndex((sql) => sql.includes("own_project")),
  );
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

/** A Tasks whose `setField` can be held per value, and the fields it ended with. */
function heldTasks() {
  const fields = new Map<string, { value: string; head: string | null }>();
  const gates = new Map<string, Promise<void>>();
  const setField = vi.fn(
    async (input: { taskId: string; key: string; value: string; head: string | null }) => {
      await gates.get(input.value);
      fields.set(`${input.taskId} ${input.key}`, { value: input.value, head: input.head });
      return null;
    },
  );
  const hold = (value: string) => {
    let release = () => {};
    gates.set(
      value,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    return () => {
      gates.delete(value);
      release();
    };
  };
  return { fields, setField, hold };
}

function unitIssues(tracker: Record<string, unknown>, now: () => number) {
  const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const issues = createIssues({
    bb,
    store,
    tasks: { crewSnapshot: async () => [] },
    tracker: { getTaskFields: async () => new Map(), listComments: async () => [], ...tracker },
    fields: { ensure: async () => undefined },
    now,
  } as never);
  return { bb, harness, store, issues };
}

const TASK = { id: "task_1", key: "BBP-1" };

describe("finding 1: verdict copies are retried until they land, newest last", () => {
  test("an outage longer than three passes still copies the verdict once Tasks answers", async () => {
    const { host, as } = await roundHost();
    const task = host.addTask("BBPLUGINS-1", { status: "todo" });
    expect((await as(["claim", "BBPLUGINS-1"])).exitCode).toBe(0);
    host.tasks.failing.add("setField");
    expect(
      (await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", SHA1])).exitCode,
    ).toBe(0);
    for (let pass = 0; pass < 4; pass += 1) await host.server.check.pass();
    expect(task.fields.has("review")).toBe(false);

    host.tasks.failing.delete("setField");
    await host.server.check.pass();
    expect(task.fields.get("review")).toMatchObject({ value: "passed", head: SHA1 });
    expect(host.server.store.unmirroredVerdicts(10)).toEqual([]);
  });

  test("a pass copying an older verdict while a newer one is recorded leaves Tasks at the newer", async () => {
    let clock = 1;
    const tasks = heldTasks();
    const { store, issues } = unitIssues({ setField: tasks.setField }, () => clock);
    store.putVerdict(
      {
        taskId: TASK.id,
        taskKey: TASK.key,
        field: "review",
        value: "passed",
        head: SHA1,
        writtenAt: new Date(1).toISOString(),
      },
      1,
    );
    const releasePassed = tasks.hold("passed");
    const pass = issues.mirrorPending();
    await vi.waitFor(() => expect(tasks.setField).toHaveBeenCalledTimes(1));
    clock = 2;
    const recorded = issues.recordVerdict(TASK, "review", "findings", SHA2);
    // Let the newer verdict's copy run as far as it can before the older one lands.
    await new Promise((resolve) => setTimeout(resolve, 20));
    releasePassed();
    await Promise.all([pass, recorded]);
    expect(tasks.fields.get("task_1 review")).toEqual({ value: "findings", head: SHA2 });
    expect(store.unmirroredVerdicts(10)).toEqual([]);
  });

  test("two verdicts recorded back to back leave Tasks at the second", async () => {
    let clock = 1;
    const tasks = heldTasks();
    const { store, issues } = unitIssues({ setField: tasks.setField }, () => clock);
    const releasePassed = tasks.hold("passed");
    const first = issues.recordVerdict(TASK, "review", "passed", SHA1);
    await vi.waitFor(() => expect(tasks.setField).toHaveBeenCalledTimes(1));
    clock = 2;
    const second = issues.recordVerdict(TASK, "review", "findings", SHA2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    releasePassed();
    await Promise.all([first, second]);
    expect(tasks.fields.get("task_1 review")).toEqual({ value: "findings", head: SHA2 });
    expect(store.unmirroredVerdicts(10)).toEqual([]);
  });

  test("a verdict whose copy fails wakes the check even with no crew", async () => {
    const { host, as } = await roundHost({ pokeDebounceMs: 40 });
    const task = host.addTask("BBPLUGINS-1", { status: "todo" });
    expect((await as(["claim", "BBPLUGINS-1"])).exitCode).toBe(0);
    const service = host.harness.behavior.runService("check");
    try {
      // The first pass finds no crew, so the loop sleeps its idle interval.
      await new Promise((resolve) => setTimeout(resolve, 60));
      host.tasks.failing.add("setField");
      expect(
        (await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", SHA1])).exitCode,
      ).toBe(0);
      host.tasks.failing.delete("setField");
      await vi.waitFor(() => expect(task.fields.get("review")).toMatchObject({ value: "passed" }), {
        timeout: 2_000,
      });
    } finally {
      service.controller.abort();
      await service.done;
    }
  });
});

describe("finding 4: every owned task's Tasks verdicts are carried, retried until done", () => {
  test("an owner the backfill infers while getTaskFields fails is listed ready once Tasks answers", async () => {
    const { host, captainId } = await roundHost();
    const written = new Date(500).toISOString();
    host.addTask("BBPLUGINS-2", {
      status: "in_review",
      description: "You are a crew thread for the Plugins Captain.\n\nNo code.",
      fields: new Map([["review", { value: "skipped", head: null, writtenAt: written }]]),
    });
    host.tasks.failing.add("taskFields");
    await upgradeFromMain(host, () => {
      const db = host.bb.storage.database();
      db.prepare("DELETE FROM task_owners").run();
      db.prepare("DELETE FROM notices WHERE key = ?").run(NOTICE.ownerBackfill);
    });
    await host.server.issuesReady;
    await host.server.ownersReady;
    host.tasks.failing.delete("taskFields");
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-2": true });
  });

  test("a claim whose verdict read fails is carried by a later pass", async () => {
    const { host, captainId, as } = await roundHost();
    host.addTask("BBPLUGINS-4", {
      status: "in_review",
      fields: new Map([
        ["review", { value: "passed", head: SHA1, writtenAt: new Date(700).toISOString() }],
      ]),
    });
    host.tasks.failing.add("taskFields");
    expect((await as(["claim", "BBPLUGINS-4"])).exitCode).toBe(0);
    host.tasks.failing.delete("taskFields");
    await host.server.check.pass();
    const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-4")!;
    expect(host.server.store.verdictsOf([task.id]).get(task.id)?.[0]).toMatchObject({
      value: "passed",
      head: SHA1,
    });
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-4": true });
  });

  test("until its verdicts are carried, an owned task is held back rather than shown not ready", async () => {
    const { host, captainId, as } = await roundHost();
    host.addTask("BBPLUGINS-4", {
      status: "in_review",
      fields: new Map([
        ["review", { value: "passed", head: SHA1, writtenAt: new Date(700).toISOString() }],
      ]),
    });
    host.tasks.failing.add("taskFields");
    expect((await as(["claim", "BBPLUGINS-4"])).exitCode).toBe(0);
    expect(await readyOf(host, captainId)).toEqual({});
    host.tasks.failing.delete("taskFields");
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-4": true });
  });
});

describe("finding 2: a verdict recorded after the cursor counts as a change", () => {
  /** An idle crew thread on an `in_review` task at 20 s, a status cursor then, and Mark seen at 25 s. */
  async function seenBeforeVerdict() {
    const { host, captainId, as } = await roundHost();
    host.setNow(20_000);
    const task = host.addTask("BBPLUGINS-1", { status: "in_review" });
    const dispatched = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(dispatched.exitCode, dispatched.stdout).toBe(0);
    const threadId = String(
      (JSON.parse(dispatched.stdout) as { results: { thread: string }[] }).results[0]?.thread,
    );
    host.updateThread(threadId, { status: "idle" });
    const { cursor } = JSON.parse((await as(["status", "--json"])).stdout) as { cursor: string };
    host.setNow(25_000);
    await host.callRpc("markSeen", { captainId, client: "test" });
    host.tasks.failing.add("setField");
    host.setNow(30_000);
    expect(
      (await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", SHA1])).exitCode,
    ).toBe(0);
    // Tasks took no copy, so to Tasks the task last changed before the cutoff.
    expect(Date.parse(task.updatedAt)).toBeLessThanOrEqual(25_000);
    return { host, captainId, as, cursor };
  }

  test("status --since shows a verdict whose Tasks copy missed", async () => {
    const { as, cursor } = await seenBeforeVerdict();
    const since = JSON.parse((await as(["status", "--since", cursor, "--json"])).stdout) as {
      rows: { state: string; task: string | null }[];
    };
    expect(since.rows).toContainEqual(
      expect.objectContaining({ state: "ready", task: "BBPLUGINS-1" }),
    );
  });

  test("Since you left shows a verdict whose Tasks copy missed", async () => {
    const { host, captainId } = await seenBeforeVerdict();
    const left = (await host.callRpc("sinceYouLeft", { captainId })) as {
      ready: { task: string }[];
    };
    expect(left.ready.map((ref) => ref.task)).toEqual(["BBPLUGINS-1"]);
  });
});

describe("finding 2: a changed-since read adds tasks whose verdict changed after the cutoff", () => {
  test("Tasks reports the thread unchanged, yet a verdict written after the cutoff brings its task", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
    onTestFinished(() => harness.lifecycle.dispose());
    const store = openStore(bb);
    store.setIssueBackfilled(0);
    store.bindIssueThread({
      threadId: "thr_crew",
      taskId: TASK.id,
      taskKey: TASK.key,
      captainId: "thr_captain",
      role: "implement",
      rung: 1,
      presetName: "Captain Implement · 1",
      liveStatus: "idle",
      source: "dispatch",
      attachedAt: 10,
      updatedAt: 10,
    });
    store.putVerdict(
      {
        taskId: TASK.id,
        taskKey: TASK.key,
        field: "review",
        value: "passed",
        head: SHA1,
        writtenAt: new Date(30_000).toISOString(),
      },
      30_000,
    );
    const row = {
      threadId: "thr_crew",
      presetName: "Captain Implement · 1",
      liveStatus: "idle",
      attachedAt: new Date(10).toISOString(),
      updatedAt: new Date(10).toISOString(),
      task: {
        id: TASK.id,
        key: TASK.key,
        title: "Ready",
        status: "in_review",
        updatedAt: new Date(20_000).toISOString(),
      },
      parentTask: null,
      fields: [],
      lastNotifyingComment: null,
    };
    // Tasks last touched the task at 20 s, before the cutoff, so a changed-since read returns nothing.
    const crewSnapshot = vi.fn(async (_ids: readonly string[], changedSince?: string) =>
      changedSince === undefined ? [row] : [],
    );
    const issues = createIssues({
      bb,
      store,
      tasks: { crewSnapshot },
      tracker: {
        getTaskFields: async () => new Map(),
        listComments: async () => [],
        setField: async () => null,
      },
      fields: { ensure: async () => undefined },
      now: () => 40_000,
    } as never);
    const rows = await issues.read(["thr_crew"], new Date(25_000).toISOString());
    expect(rows.map((entry) => entry.task.key)).toEqual([TASK.key]);
  });
});

describe("finding 3: a Tasks that stays down is retried with a growing delay", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("ten minutes of outage, with a reader every second, makes a bounded number of attempts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
    onTestFinished(() => harness.lifecycle.dispose());
    const store = openStore(bb);
    bb.storage.database().exec(
      `INSERT INTO crew_roles (thread_id, captain_id, role, report_due_since, contract_sent)
         VALUES ('thr_crew', 'thr_captain', 'implement', 10, 1)`,
    );
    const crewSnapshot = vi.fn(async () => {
      throw new TrackerError("plugin scott-tasks is not loaded", { cause: null, timedOut: false });
    });
    const issues = createIssues({
      bb,
      store,
      tasks: { crewSnapshot },
      tracker: {
        getTaskFields: async () => new Map(),
        listComments: async () => [],
        setField: async () => null,
      },
      fields: { ensure: async () => undefined },
      now: () => 0,
    } as never);
    await issues.ensure();
    for (let second = 0; second < 600; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      void issues.ensure();
      await issues.read(["thr_crew"]).catch(() => undefined);
    }
    // 1, 2, 4, … 32 s, then every 60 s: 15 attempts in 10 minutes.
    expect(crewSnapshot.mock.calls.length).toBeGreaterThanOrEqual(12);
    expect(crewSnapshot.mock.calls.length).toBeLessThanOrEqual(16);
    const warnings = harness.inspection.logEntries.filter((entry) => entry.level === "warn");
    expect(warnings.length).toBeLessThanOrEqual(16);
  });
});

describe("finding 5: a report with no delivery takes its first delivery state", () => {
  test("null then pending stores pending", () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
    onTestFinished(() => harness.lifecycle.dispose());
    const store = openStore(bb);
    const report = (delivery: { state: string } | null) => ({
      commentId: "c1",
      threadId: "thr_crew",
      taskId: "task_1",
      taskKey: "BBP-1",
      createdAt: 10,
      notify: true,
      delivery,
    });
    store.mirrorReport(report(null), 1);
    store.mirrorReport(report({ state: "pending" }), 2);
    expect(store.latestReports(["thr_crew"])[0]?.delivery).toEqual({ state: "pending" });
  });
});
