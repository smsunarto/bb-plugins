import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { z } from "zod";
import {
  activeTasksTag,
  captainContract,
  crewTag,
  DRIVE_EXCERPT_BYTES,
  driveTag,
} from "../contract/rpc.ts";
import { readInside } from "./drive.ts";
import { DRIVE_WALK_MAX, listDrive, TASKS_READ_MAX, TASKS_SHOWN, watchDrive } from "./overview.ts";
import {
  captainHost,
  captainSession,
  deferred,
  expectCliOk,
  makeShipSummary,
  newCaptain,
  openStoredAsk,
  pendingInteraction,
  seedTaskOwner,
  SERVER_HOST,
  sleep,
  taskCalls,
  writeDrive,
} from "../../test/test-host.ts";

type Listing = z.infer<typeof captainContract.tasks.output>;
type Drive = z.infer<typeof captainContract.drive.output>;
type WatchMethod = "tasks" | "crew" | "drive" | "activeTasks";

const settle = (ms = 80) => sleep(ms);
const SCAN_MS = 40;
const reviewed = (head: string | null = null) => ({
  fields: new Map([["review", { value: "passed", head, writtenAt: "2026-04-01T00:00:00.000Z" }]]),
});
const writeAll = (dir: string, files: Record<string, string | Buffer>) => {
  for (const [rel, data] of Object.entries(files)) {
    const p = join(dir, rel);
    fs.mkdirSync(dirname(p), { recursive: true });
    fs.writeFileSync(p, data);
  }
};
function tempDir(prefix = "captain-drive-", real = false): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return real ? fs.realpathSync(dir) : dir;
}

async function overviewHost(options: Parameters<typeof captainHost>[0] = {}) {
  const s = await captainSession(options);
  const { host, captainId, rpc, dispatch, invalidations } = s;
  const tasks = () => rpc<Listing>("tasks", { captainId });
  const drive = () => rpc<Drive>("drive", { captainId });
  const watch = (m: WatchMethod) =>
    host.harness.behavior.experimental_watchRpc(m, { input: { captainId } });
  return Object.assign(s, {
    tasks,
    drive,
    watch,
    activeTasks: () => rpc<Listing>("activeTasks", { captainId }),
    driveDir: join(host.storageRoot, captainId),
    withWatch: async <T>(method: WatchMethod, fn: () => Promise<T>) => {
      const stop = watch(method);
      try {
        if (method === "drive") await drive();
        await settle(method === "drive" ? 100 : 80);
        return await fn();
      } finally {
        stop();
      }
    },
    callsOf: (m: string) => taskCalls(host, m),
    trackTags: () => {
      const before = invalidations().length;
      return () => invalidations().slice(before);
    },
    tagCount: (tag: string) => invalidations().filter((t) => t === tag).length,
    /** A task this Captain created: the Overview lists only its own tasks. */
    own(
      key: string,
      overrides: Parameters<typeof host.addTask>[1] & {
        fields?: Map<string, { value: string; head: string | null; writtenAt: string }>;
      } = {},
      owner = captainId,
    ) {
      const { fields, ...rest } = overrides;
      const task = host.addTask(key, rest);
      seedTaskOwner(host.server.store, owner, task.id, key, { at: 0 });
      // A verdict lives in Captain's `issue_verdicts`, as `bb captain verdict` writes it.
      for (const [field, verdict] of fields ?? [])
        host.server.store.putVerdict({ taskId: task.id, taskKey: key, field, ...verdict }, 0);
      return task;
    },
    failingCrew: async (key = "BBPLUGINS-1") => {
      const task = host.addTask(key, { status: "in_progress" });
      const threadId = await dispatch(key);
      host.tasks.failing.add("crewSnapshot");
      expect(await tasks()).toMatchObject({ crewError: expect.stringContaining("crewSnapshot") });
      return { task, threadId };
    },
  });
}

function expectActiveListStatuses(calls: { method: string; input: unknown }[]) {
  const listCalls = calls.filter((c) => c.method === "listTasks");
  expect(listCalls.length).toBeGreaterThan(0);
  for (const call of listCalls)
    expect((call.input as { statuses?: string[] }).statuses).toEqual(["in_progress", "in_review"]);
}

describe("tasks", () => {
  test("open tasks of the Captain's repos, waiting on the user first, with their crew", async () => {
    const s = await overviewHost();
    const { host } = s;
    s.own("BBPLUGINS-1", { status: "backlog", updatedAt: "2026-01-05T00:00:00.000Z" });
    s.own("BBPLUGINS-2", { status: "todo", updatedAt: "2026-01-04T00:00:00.000Z" });
    host.addTask("BBPLUGINS-3", { status: "in_progress", updatedAt: "2026-01-01T00:00:00.000Z" });
    s.own("BBPLUGINS-4", { status: "in_progress", updatedAt: "2026-01-03T00:00:00.000Z" });
    host.addTask("BBPLUGINS-5", { status: "in_review" });
    s.own("BBPLUGINS-6", { status: "in_review", ...reviewed() });
    for (const [k, status] of [
      ["BBPLUGINS-7", "done"],
      ["BBPLUGINS-8", "canceled"],
      ["OTHER-1", "in_review"],
    ] as const)
      host.addTask(k, { status });
    const [busy, errored] = [await s.dispatch("BBPLUGINS-3"), await s.dispatch("BBPLUGINS-5")];
    host.updateThread(busy, { status: "active" });
    host.updateThread(errored, { status: "error" });

    const listing = await s.tasks();
    expect(listing.tasks.map((t) => t.key)).toEqual(
      [6, 5, 4, 3, 2, 1].map((n) => `BBPLUGINS-${n}`),
    );
    expect(listing.tasks[0]).toMatchObject({ ready: true, crew: null });
    expect(listing.tasks[1]).toMatchObject({
      ready: false,
      crew: { threadId: errored, role: "Implement", state: "errored" },
    });
    expect(listing.tasks[3]).toMatchObject({
      crew: { threadId: busy, role: "Implement", state: "working" },
    });
    expect(listing).toMatchObject({ total: 6, truncated: false, crewError: null, unavailable: [] });
  });

  test("each crew carries when its stretch began and when it last reported", async () => {
    const s = await overviewHost();
    s.own("BBPLUGINS-1", { status: "in_progress" });
    s.host.setNow(10_000);
    const crew = await s.dispatch("BBPLUGINS-1");
    const crewRow = async () => (await s.tasks()).tasks[0]?.crew;
    // Dispatch alone starts the clock.
    expect(await crewRow()).toMatchObject({ since: expect.any(Number) });
    s.host.server.store.setReportDue(crew, 20_000);
    expect(await crewRow()).toMatchObject({ since: 20_000, reportedAt: null });
    s.host.setNow(50_000);
    s.host.report("BBPLUGINS-1", crew, "Final: done");
    expect(await crewRow()).toMatchObject({ since: 50_000, reportedAt: 50_000 });
  });

  test("a low-priority task not started is parked and ranks last; one under way is not", async () => {
    const s = await overviewHost();
    s.own("BBPLUGINS-1", { status: "backlog", priority: "low" });
    s.own("BBPLUGINS-2", { status: "backlog", priority: "none" });
    s.own("BBPLUGINS-3", { status: "in_progress", priority: "low" });
    expect((await s.tasks()).tasks.map((task) => [task.key, task.parked ?? false])).toEqual([
      ["BBPLUGINS-3", false],
      ["BBPLUGINS-2", false],
      ["BBPLUGINS-1", true],
    ]);
  });

  test("a task carries its newest report's first line, read once for the whole list", async () => {
    const { host, dispatch, tasks, asJson } = await overviewHost();
    const threads: string[] = [];
    for (const n of [1, 2]) {
      host.addTask(`BBPLUGINS-${n}`, { status: "in_progress" });
      threads.push(await dispatch(`BBPLUGINS-${n}`));
    }
    for (const body of ["Blocked: Pick a unit\n\nDetail", "Final: Scaled\n\nMore"]) {
      host.setNow(host.now() + 1_000);
      await asJson(["report", "BBPLUGINS-1", "--body", body], threads[0]);
    }
    const lines = async () =>
      Object.fromEntries((await tasks()).tasks.map((task) => [task.key, task.report]));
    expect(await lines()).toEqual({ "BBPLUGINS-1": "Final: Scaled", "BBPLUGINS-2": undefined });
    // Two in one millisecond: the later one. Then a newest with no line yet: none, not an older one.
    await asJson(["report", "BBPLUGINS-1", "--body", "Final: Rounded"], threads[0]);
    expect(await lines()).toMatchObject({ "BBPLUGINS-1": "Final: Rounded" });
    host
      .database()
      .exec(
        "UPDATE crew_reports SET first_line = NULL WHERE id = (SELECT max(id) FROM crew_reports)",
      );
    expect((await lines())["BBPLUGINS-1"]).toBeUndefined();
  });

  test("a task's stopped thread speaks for it before an idle one, and a working one before both", async () => {
    const { host, captainId, dispatch, tasks } = await overviewHost();
    writeDrive(host, captainId, "repos/BBPLUGINS.md", "Repo: org/a");
    host.addTask("BBPLUGINS-1", { status: "in_progress" });
    const stopped = await dispatch("BBPLUGINS-1");
    const idle = await dispatch("BBPLUGINS-1", "Review", ["--base-branch", "x"]);
    host.stopThread(stopped);
    host.updateThread(idle, { status: "idle" });
    const crew = async () => (await tasks()).tasks[0]?.crew;
    expect(await crew()).toMatchObject({ threadId: stopped, state: "stopped" });
    host.updateThread(idle, { status: "active" });
    expect(await crew()).toMatchObject({ threadId: idle, state: "working" });
  });

  test("pages past Tasks' page size, ranks all rows, and distinguishes exact page vs read bound", async () => {
    const s1 = await overviewHost();
    for (let i = 1; i <= 600; i += 1) s1.own(`BBPLUGINS-${i}`, { status: "backlog" });
    s1.own("BBPLUGINS-601", { status: "in_review", ...reviewed() });
    const listing = await s1.tasks();
    expect(listing.tasks[0]).toMatchObject({ key: "BBPLUGINS-601", ready: true });
    expect(listing.tasks).toHaveLength(TASKS_SHOWN);
    expect(listing).toMatchObject({ total: 601, truncated: false });
    expect(s1.callsOf("listTasks").length).toBeGreaterThan(1);

    const s2 = await overviewHost();
    for (let i = 1; i <= 100; i += 1) s2.own(`BBPLUGINS-${i}`);
    expect(await s2.tasks()).toMatchObject({ total: 100, truncated: false });
    for (let i = 101; i <= TASKS_READ_MAX + 1; i += 1) s2.own(`BBPLUGINS-${i}`);
    expect(await s2.tasks()).toMatchObject({ total: TASKS_READ_MAX, truncated: true });
  });

  test("restarts a stale continuation once and drops the abandoned page", async () => {
    const s = await overviewHost();
    for (let i = 1; i <= 501; i += 1) s.own(`BBPLUGINS-${i}`);
    s.host.tasks.staleTaskPages = 1;
    await expect(s.tasks()).resolves.toMatchObject({
      total: 501,
      truncated: false,
      unavailable: [],
    });
    const noCursor = expect.not.objectContaining({ cursor: expect.anything() });
    const hasCursor = expect.objectContaining({ cursor: expect.any(String) });
    expect(s.callsOf("listTasks").map(({ input }) => input)).toEqual([
      noCursor,
      hasCursor,
      noCursor,
      hasCursor,
    ]);
    s.host.tasks.staleTaskPages = 3;
    await expect(s.tasks()).rejects.toThrow(/task-list data changed/u);
    expect(s.host.tasks.staleTaskPages).toBe(1);
  });

  test("failed crewSnapshot, archived crew, and Tasks down degrade or fail as expected", async () => {
    const { host, dispatch, tasks } = await overviewHost();
    host.addTask("BBPLUGINS-1", { status: "in_progress" });
    const crew = await dispatch("BBPLUGINS-1");
    expect((await tasks()).tasks[0]?.crew).not.toBeNull();
    host.tasks.failing.add("crewSnapshot");
    const failed = await tasks();
    expect(failed.tasks).toEqual([expect.objectContaining({ key: "BBPLUGINS-1", crew: null })]);
    expect(failed.crewError).toMatch(/crewSnapshot/u);
    host.tasks.failing.delete("crewSnapshot");
    host.updateThread(crew, { archivedAt: 5_000 });
    expect((await tasks()).tasks).toEqual([expect.objectContaining({ crew: null })]);
    host.tasks.down = true;
    await expect(tasks()).rejects.toThrow(/scott-tasks/u);
  });

  test("a repo whose list fails is named, and the other repos' tasks stay", async () => {
    const s = await overviewHost();
    const { host } = s;
    const twoId = await newCaptain(host, "--name Both --repo bb-plugins --repo rampage".split(" "));
    const two = () => s.rpc<Listing>("tasks", { captainId: twoId });
    s.own("BBPLUGINS-1", { status: "todo" }, twoId);
    const failed = host.tasks.projects.find((p) => p.prefix !== "BBPLUGINS")!;
    s.own(`${failed.prefix}-1`, { status: "todo" }, twoId);
    host.tasks.failing.add(`listTasks:${failed.id}`);
    const listing = await two();
    expect(listing.tasks.map((t) => t.key)).toEqual(["BBPLUGINS-1"]);
    expect(listing.unavailable).toEqual([failed.name]);
    // Every repo failing fails the read, so cached rows are labelled instead of emptied.
    const kept = host.tasks.projects.find((p) => p.prefix === "BBPLUGINS");
    host.tasks.failing.add(`listTasks:${kept?.id}`);
    await expect(two()).rejects.toThrow(/listTasks/u);
  });

  test("shares the banner crew read's tag, so every crew refresh reaches it", () => {
    const input = { captainId: "thr_captain" };
    const tags = (m: "crew" | "tasks" | "drive") =>
      (captainContract[m].tags as (r: typeof input) => string[])(input);
    expect(tags("tasks")).toEqual(tags("crew"));
    expect(tags("drive")).toEqual([driveTag("thr_captain")]);
  });
});

describe("drive", () => {
  test("top-level rules first, then most recently changed with excerpts, and CLI write refreshes Drive", async () => {
    const { host, captainId, drive, driveDir, trackTags, as } = await overviewHost();
    const oldMd = writeDrive(host, captainId, "briefs/OLD.md", "# Old brief");
    const newMd = writeDrive(host, captainId, "briefs/NEW.md", "# New brief\n\nBody");
    writeDrive(host, captainId, ".cache/x.md", "hidden");
    writeDrive(host, captainId, ".CREW.md.abc.tmp", "temp");
    const shot = join(driveDir, "shot.png");
    fs.writeFileSync(shot, Buffer.from([0x89, 0x50]));
    for (const [p, t] of [
      [oldMd, 1_000],
      [newMd, 3_000],
      [shot, 2_000],
    ] as const)
      fs.utimesSync(p, t, t);

    const res = await drive();
    const expected = "CAPTAIN.md CREW.md NOTES.md briefs/NEW.md shot.png briefs/OLD.md".split(" ");
    expect(res.files.map((f) => f.path)).toEqual(expected);
    expect(res.total).toBe(6);
    expect(res.files[3]).toMatchObject({
      name: "NEW.md",
      folder: "briefs",
      excerpt: "# New brief\n\nBody",
    });
    expect(res.files[4]).toMatchObject({ folder: null, excerpt: null });
    expect(res.folder).toEqual({ hostId: SERVER_HOST, path: driveDir });

    const tags = trackTags();
    expectCliOk(await as(["drive", "write", "briefs/BBPLUGINS-1.md", "--content", "# Brief"]));
    expect(tags()).toContain(driveTag(captainId));
  });
});

describe("crew status changes & shared crew read", () => {
  test("a crew thread going active refreshes the read, which then shows it working", async () => {
    const { host, captainId, dispatch, tasks, trackTags } = await overviewHost();
    host.addTask("BBPLUGINS-2", { status: "in_progress" });
    const second = await dispatch("BBPLUGINS-2");
    host.updateThread(second, { status: "idle" });
    const state = async () => (await tasks()).tasks[0]?.crew?.state;
    expect(await state()).toBe("idle");

    const tags = trackTags();
    const active = host.updateThread(second, { status: "active" });
    await host.emitThread("thread.active", { ...active, parentThreadId: captainId });
    expect(tags()).toContain(crewTag(captainId));
    expect(await state()).toBe("working");
  });

  test("the banner's interaction read starts while Tasks answers, and the Overview shares the crew read", async () => {
    const { host, captainId, dispatch, rpc, tasks, callsOf } = await overviewHost();
    host.addTask("BBPLUGINS-2");
    const blocked = await dispatch("BBPLUGINS-2");
    host.updateThread(blocked, { status: "idle", hasPendingInteraction: true });
    host.interactions.set(blocked, [pendingInteraction(blocked, "int_1")]);
    const hold = deferred();
    host.crewSnapshotHold.gate = hold.promise;
    const [beforeInt, before] = [
      host.sdkCalls("threads.interactions.list").length,
      callsOf("crewSnapshot").length,
    ];
    const [banner, overview] = [rpc("crew", { captainId }), tasks()];
    await settle();
    // Tasks has not answered, yet the read that needs only the threads ran.
    const intCalls = host.sdkCalls<{ threadId: string }>("threads.interactions.list");
    expect(intCalls.slice(beforeInt).map((a) => a.threadId)).toEqual([blocked]);
    host.crewSnapshotHold.gate = null;
    hold.resolve();
    expect(((await banner) as { items: unknown[] }).items).toEqual([
      expect.objectContaining({ kind: "blocked", task: "BBPLUGINS-2" }),
    ]);
    expect((await overview).tasks).toEqual([
      expect.objectContaining({
        key: "BBPLUGINS-2",
        crew: expect.objectContaining({ threadId: blocked, state: "needs-input" }),
      }),
    ]);
    // One crew snapshot served both reads.
    expect(callsOf("crewSnapshot").length - before).toBe(1);
  });
});

describe("the Tasks recheck & crew poll", () => {
  test("refreshes when only the count changes from exact to truncated", async () => {
    const s = await overviewHost();
    for (let i = 1; i <= TASKS_READ_MAX; i += 1) s.own(`BBPLUGINS-${i}`);
    expect(await s.tasks()).toMatchObject({ total: TASKS_READ_MAX, truncated: false });
    await s.withWatch("tasks", async () => {
      const tags = s.trackTags();
      s.host.addTask(`BBPLUGINS-${TASKS_READ_MAX + 1}`);
      await vi.waitFor(() => expect(tags()).toContain(crewTag(s.captainId)));
      expect(await s.tasks()).toMatchObject({ total: TASKS_READ_MAX, truncated: true });
    });
  });

  test.each([
    ["refreshes the missing crew link when crewSnapshot alone recovers", false],
    ["a successful Retry broadcasts recovery to other watchers", true],
  ] as const)("%s", async (_label, manualRetry) => {
    const s = await overviewHost(manualRetry ? { tasksPollMs: 60_000 } : {});
    const { threadId } = await s.failingCrew();
    await s.withWatch("tasks", async () => {
      const tags = s.trackTags();
      s.host.tasks.failing.delete("crewSnapshot");
      if (!manualRetry) await vi.waitFor(() => expect(tags()).toContain(crewTag(s.captainId)));
      expect(await s.tasks()).toMatchObject({
        crewError: null,
        tasks: [expect.objectContaining({ crew: expect.objectContaining({ threadId }) })],
      });
      if (manualRetry) {
        expect(tags()).toEqual([crewTag(s.captainId)]);
        await s.tasks();
        expect(tags()).toEqual([crewTag(s.captainId)]);
      }
    });
  });

  test("publishes task edits while a recovery probe is held and shares that probe", async () => {
    const s = await overviewHost({ crewPollMs: 60_000 });
    const { task, threadId } = await s.failingCrew();
    const gate = deferred();
    onTestFinished(() => gate.resolve());
    const [snaps, pages, tag] = [
      () => s.callsOf("crewSnapshot").length,
      () => s.callsOf("listTasks").length,
      crewTag(s.captainId),
    ];
    await s.withWatch("tasks", async () => {
      const [tags, held] = [s.trackTags(), snaps() + 1];
      s.host.crewSnapshotHold.gate = gate.promise;
      s.host.tasks.failing.delete("crewSnapshot");
      task.title = "Edited while crew is unavailable";
      await vi.waitFor(() => expect([snaps(), tags()]).toEqual([held, [tag]]));
      task.title = "Edited again while crew is unavailable";
      await vi.waitFor(() => expect(tags()).toEqual([tag, tag]));

      const beforeRefresh = pages();
      const refreshed = s.tasks();
      await vi.waitFor(() => expect(pages()).toBeGreaterThan(beforeRefresh));
      expect(snaps()).toBe(held);
      gate.resolve();
      expect(await refreshed).toMatchObject({
        crewError: null,
        tasks: [
          expect.objectContaining({
            title: "Edited again while crew is unavailable",
            crew: expect.objectContaining({ threadId }),
          }),
        ],
      });
      expect(snaps()).toBe(held);
      expect(tags()).toEqual([tag, tag, tag]);
    });
  });

  test("refreshes from a new snapshot when a task edit overtakes an ordinary crew read", async () => {
    const s = await overviewHost({ crewPollMs: 60_000 });
    const { host } = s;
    host.addTask("BBPLUGINS-1", { status: "in_progress" });
    const threadId = await s.dispatch("BBPLUGINS-1");
    expect(await s.tasks()).toMatchObject({ crewError: null });
    const held = deferred();
    onTestFinished(() => held.resolve());
    const snaps = () => s.callsOf("crewSnapshot").length;
    await s.withWatch("tasks", async () => {
      const [before, tags] = [snaps(), s.trackTags()];
      host.crewSnapshotHold.afterCapture = held.promise;
      const original = s.tasks();
      await vi.waitFor(() => expect(snaps()).toBe(before + 1));
      host.crewSnapshotHold.afterCapture = null;
      const added = s.own("BBPLUGINS-2", { status: "in_progress" });
      host.attach(added.id, threadId, "Captain Implement");
      await vi.waitFor(() => expect(tags()).toContain(crewTag(s.captainId)));

      const refreshed = s.tasks();
      await vi.waitFor(() => expect(snaps()).toBe(before + 2));
      held.resolve();
      const listing = await refreshed;
      expect(listing.crewError).toBeNull();
      expect(listing.tasks.find((t) => t.key === added.key)?.crew?.threadId).toBe(threadId);
      await original;
    });
  });

  test.each(["tasks", "drive"] as const)(
    "while watched, an external edit refreshes %s; unwatched, nothing does",
    async (method) => {
      const s = await overviewHost({ crewPollMs: 60_000 });
      const task = s.own("BBPLUGINS-1", { status: "todo" });
      const tag = method === "tasks" ? crewTag(s.captainId) : driveTag(s.captainId);
      const stop = s.watch(method);
      if (method === "drive") await s.drive();
      else await settle();
      const tags = s.trackTags();
      if (method === "tasks")
        Object.assign(task, {
          status: "in_progress",
          updatedAt: new Date(Date.now() + 1_000).toISOString(),
        });
      else writeDrive(s.host, s.captainId, "NOTES.md", "# Notes\n\nEdited by hand");
      await settle(200);
      expect(tags()).toContain(tag);

      stop();
      if (method === "drive") await s.drive();
      await settle();
      const after = s.trackTags();
      if (method === "tasks") task.status = "in_review";
      else writeDrive(s.host, s.captainId, "NOTES.md", "# Notes\n\nAgain");
      await settle(200);
      expect(after()).not.toContain(tag);
    },
  );

  test("Tasks going down and coming back each refresh the read, with nothing else changed", async () => {
    const s = await overviewHost({ crewPollMs: 60_000 });
    s.host.addTask("BBPLUGINS-1", { status: "todo" });
    await s.withWatch("tasks", async () => {
      for (const down of [true, false]) {
        const before = s.tagCount(crewTag(s.captainId));
        s.host.tasks.down = down;
        await settle(200);
        expect(s.tagCount(crewTag(s.captainId))).toBe(before + 1);
      }
    });
  });

  test("the banner's and the Overview's watched reads share one poll per Captain", async () => {
    // A poll interval far longer than the test: each running loop polls exactly once.
    const { host, captainId, watch } = await overviewHost({ crewPollMs: 60_000 });
    const polls = () =>
      host
        .sdkCalls<{ parentThreadId?: string }>("threads.list")
        .filter((a) => a.parentThreadId === captainId).length;
    const start = polls();
    const [banner, overview] = [watch("crew"), watch("tasks")];
    await settle();
    expect(polls() - start).toBe(1);
    // With the banner gone, the loop keeps running for the Overview; with both gone, it stops.
    banner();
    overview();
    await settle();
    const again = watch("tasks");
    await settle();
    expect(polls() - start).toBe(2);
    again();
  });
});

describe("Drive bounds", () => {
  test("a card never carries more than the excerpt cap, even from a wide cached read", async () => {
    const { as, drive } = await overviewHost();
    const big = `# Big brief\n\n${"é and more text. ".repeat(4_000)}`;
    // `drive write` caches the whole file, as a crew session build does for CREW.md.
    expectCliOk(await as(["drive", "write", "briefs/BIG.md", "--content", big]));
    const ex = (await drive()).files.find((f) => f.path === "briefs/BIG.md")?.excerpt ?? "";
    expect(Buffer.byteLength(ex)).toBeLessThanOrEqual(DRIVE_EXCERPT_BYTES);
    expect([ex.startsWith("# Big brief"), ex.endsWith("\uFFFD")]).toEqual([true, false]);
  });

  test("excerpts respect UTF-8 bounds and read only regular files inside Drive", () => {
    const root = tempDir("captain-drive-", true);
    const [drive, outside] = [join(root, "drive"), join(root, "outside")];
    writeAll(root, { "outside/SECRET.md": "# secret", "drive/NOTES.md": "# notes" });
    fs.symlinkSync(join(outside, "SECRET.md"), join(drive, "link.md"));
    fs.symlinkSync(outside, join(drive, "out"));
    execFileSync("mkfifo", [join(drive, "pipe.md")]);
    expect(readInside(drive, join(drive, "NOTES.md"), 1_200)).toBe("# notes");
    for (const bad of ["link.md", join("out", "SECRET.md"), "pipe.md"])
      expect(readInside(drive, join(drive, bad), 1_200)).toBeNull();

    const file = join(drive, "x.md");
    fs.writeFileSync(file, "ab".repeat(30_000) + "é".repeat(1_000));
    expect(readInside(drive, file, 1_200)).toBe("ab".repeat(600));
    fs.writeFileSync(file, `a${"é".repeat(2_000)}`);
    const head = readInside(drive, file, 1_200) ?? "";
    expect(Buffer.byteLength(head)).toBeLessThanOrEqual(1_200);
    expect(head).toBe(`a${"é".repeat(599)}`);
    // 1,196 + 3 bytes of U+FFFD fill 1,199; the 4-byte emoji does not fit.
    fs.writeFileSync(file, `${"a".repeat(1_196)}\uFFFD🙂 and more`);
    expect(readInside(drive, file, 1_200)).toBe(`${"a".repeat(1_196)}\uFFFD`);
  });

  test("symlinks out of thread storage or inside Drive are never followed, and loops never hang", async () => {
    const { drive, driveDir } = await overviewHost();
    const outside = tempDir("captain-outside-");
    writeAll(outside, { "SECRET.md": "# secret" });
    fs.rmSync(driveDir, { recursive: true, force: true });
    fs.symlinkSync(outside, driveDir);
    expect(await drive()).toEqual({ total: 0, truncated: false, files: [], folder: null });
    expect(listDrive(driveDir).files).toEqual([]);

    const dir = tempDir();
    writeAll(dir, { "NOTES.md": "# Notes" });
    for (const [src, dst] of [
      [outside, "outdir"],
      [join(outside, "SECRET.md"), "linked.md"],
      [".", "a"],
      [".", "b"],
    ] as const)
      fs.symlinkSync(src, join(dir, dst));
    expect(listDrive(dir)).toMatchObject({
      files: [expect.objectContaining({ path: "NOTES.md" })],
      truncated: false,
    });
  });

  test("the walk stops at its bound and says so; an unreadable folder skips only itself", () => {
    const dir = tempDir();
    writeAll(dir, { "CREW.md": "# Crew", "locked/x.md": "x" });
    fs.chmodSync(join(dir, "locked"), 0o000);
    expect(listDrive(dir).files.map((f) => f.path)).toEqual(["CREW.md"]);
    fs.chmodSync(join(dir, "locked"), 0o755);

    fs.mkdirSync(join(dir, "many"));
    for (let i = 0; i < DRIVE_WALK_MAX + 100; i += 1)
      fs.writeFileSync(join(dir, "many", `${i}.md`), "");
    const listed = listDrive(dir);
    expect(listed.truncated).toBe(true);
    expect(listed.files.length).toBeLessThan(DRIVE_WALK_MAX);
    // Breadth first: the top-level files are read before the big folder.
    expect(listed.files[0]?.path).toBe("CREW.md");
  });
});

describe("Drive scan", () => {
  const scanned = (scan: () => Promise<string>) => {
    let changes = 0;
    // A scan's baseline, kept as the registry keeps it.
    let base: string | undefined;
    const abort = new AbortController();
    const done = watchDrive({
      baseline: () => base,
      setBaseline: (sig) => void (base = sig ?? undefined),
      scan,
      signal: abort.signal,
      onChange: () => void (changes += 1),
      scanMs: SCAN_MS,
    });
    onTestFinished(async () => (abort.abort(), await done));
    return {
      changes: () => changes,
      abort,
      done,
      /** One scan period and a margin. */
      expectScan: async (n: number) => (await settle(SCAN_MS + 30), expect(changes).toBe(n)),
    };
  };
  const scanDir = (dir: string) => scanned(async () => listDrive(dir).signature);

  test("file edit, replaced folder, and deep edit in 280th folder are each picked up within one scan", async () => {
    const dir = tempDir("captain-scan-");
    writeAll(dir, { "NOTES.md": "one", "briefs/a.md": "a" });
    const scan = scanDir(dir);
    await scan.expectScan(0);
    fs.writeFileSync(join(dir, "NOTES.md"), "one, edited");
    await scan.expectScan(1);
    await scan.expectScan(1);
    fs.renameSync(join(dir, "briefs"), join(dir, ".old-briefs"));
    writeAll(dir, { "briefs/a.md": "a" });
    await scan.expectScan(2);
    fs.writeFileSync(join(dir, "briefs", "b.md"), "b");
    await scan.expectScan(3);

    const deep = tempDir("captain-scan-");
    for (let i = 0; i < 280; i += 1) fs.mkdirSync(join(deep, `f${String(i).padStart(3, "0")}`));
    expect(listDrive(deep).truncated).toBe(false);
    fs.writeFileSync(join(deep, "f279", "deep.md"), "one");
    const deepScan = scanDir(deep);
    fs.writeFileSync(join(deep, "f279", "deep.md"), "one, edited");
    await deepScan.expectScan(1);
  });

  test("a CLI write refreshes once with no extra scan pushes, and another client's read never hides hand edits", async () => {
    const { host, captainId, as, drive, withWatch, tagCount, trackTags } = await overviewHost();
    await withWatch("drive", async () => {
      const before = tagCount(driveTag(captainId));
      await as(["drive", "write", "briefs/B.md", "--content", "# B"]);
      expect(tagCount(driveTag(captainId)) - before).toBe(1);
      await settle(200);
      expect(tagCount(driveTag(captainId)) - before).toBe(1);

      const tags = trackTags();
      writeDrive(host, captainId, "NOTES.md", "# Notes\n\nEdited by hand");
      // A second client reads the Drive on its own before the next scan.
      await drive();
      await settle(200);
      expect(tags()).toContain(driveTag(captainId));
    });
  });

  test("a scan that finishes after the watch ends publishes nothing", async () => {
    const nextScan = deferred<string>();
    let scans = 0;
    const scan = scanned(() => (++scans === 1 ? Promise.resolve("before") : nextScan.promise));
    // Abort while a scan that will find a change is in flight.
    await vi.waitFor(() => expect(scans).toBe(2));
    scan.abort.abort();
    nextScan.resolve("after");
    await scan.done;
    expect(scan.changes()).toBe(0);
  });
});

describe("activeTasks banner read", () => {
  test("queries only in_progress and in_review statuses and ranks errored and needs-input first", async () => {
    const s = await overviewHost();
    s.own("BBPLUGINS-1", { status: "backlog" });
    s.own("BBPLUGINS-2", { status: "todo" });
    for (const n of [3, 4, 6]) s.own(`BBPLUGINS-${n}`, { status: "in_progress" });
    s.own("BBPLUGINS-5", { status: "in_review", ...reviewed("h1") });
    s.host.updateThread(await s.dispatch("BBPLUGINS-3"), { status: "active" });
    s.host.updateThread(await s.dispatch("BBPLUGINS-4"), {
      status: "idle",
      hasPendingInteraction: true,
    });
    s.host.updateThread(await s.dispatch("BBPLUGINS-6"), { status: "error" });

    const callsBefore = s.host.tasks.calls.length;
    const listing = await s.activeTasks();
    expectActiveListStatuses(s.host.tasks.calls.slice(callsBefore));
    expect(listing.tasks.map((t) => t.key)).toEqual([
      "BBPLUGINS-6",
      "BBPLUGINS-4",
      "BBPLUGINS-5",
      "BBPLUGINS-3",
    ]);
    expect(listing.total).toBe(4);
  });

  test("a ready task carries the link to its change from the newest ship ask at its reviewed head", async () => {
    const s = await overviewHost();
    const { store } = s.host.server;
    const [HEAD, OLD, REPO] = ["a".repeat(40), "b".repeat(40), "smsunarto/bb-plugins"];
    let askedAt = 1_000;
    const openShip = (
      n: number,
      o: {
        pr?: [number, string];
        path?: "pr" | "direct";
        none?: boolean;
        head?: string;
        owner?: string;
      },
    ) => {
      const head = o.head ?? HEAD;
      const [num, headBranch] = o.pr ?? [];
      const pr = num
        ? {
            number: num,
            title: "Change",
            url: `https://github.com/${REPO}/pull/${num}`,
            state: "open" as const,
            baseBranch: "main",
            headSha: head,
            headBranch: headBranch!,
            headOwner: "smsunarto",
          }
        : null;
      const shipData = o.none
        ? null
        : JSON.stringify(
            makeShipSummary(head, { mergeBase: null, commits: [], path: o.path ?? "pr", pr }),
          );
      return openStoredAsk(store, o.owner ?? s.captainId, {
        taskKey: `BBPLUGINS-${n}`,
        head,
        verdict: "passed",
        shipData,
        text: `Ship BBPLUGINS-${n}?`,
        askedAt: askedAt++,
      });
    };
    const prAsk = (n: number, num: number, branch: string, head = HEAD, owner = s.captainId) =>
      openShip(n, { pr: [num, branch], head, owner });
    const ready = (n: number, head: string | null = HEAD) =>
      s.own(`BBPLUGINS-${n}`, { status: "in_review", ...reviewed(head) });

    for (const n of [1, 2, 3, 4, 5, 9, 10]) ready(n);
    ready(7, "abc1234");
    ready(8, null);
    s.own("BBPLUGINS-6", { status: "in_progress" });

    prAsk(1, 40, "scott/old");
    // Another Captain's newer ask on the same task is not this Captain's change.
    prAsk(1, 99, "scott/other", HEAD, "thr_other");
    // The newest of this Captain's asks wins, answered or not.
    store.answerAsk(prAsk(1, 41, "scott/new").id, "Hold", "user", askedAt);
    openShip(2, { path: "direct" });
    // Its only ship ask covers an older head: no link to a change review moved past.
    prAsk(3, 43, "scott/three", OLD);
    // Ready with no ship ask, and a ship ask with no snapshot: no link.
    openShip(5, { none: true });
    // Not ready: no link even with a ship ask on record.
    prAsk(6, 44, "scott/six");
    // A review with a short or no head names no change: no link, never an ask at another head.
    prAsk(7, 45, "scott/seven");
    prAsk(8, 46, "scott/eight");
    // A superseded ask is skipped for the newest one still standing at the head.
    prAsk(9, 47, "scott/nine-kept");
    store.answerAsk(prAsk(9, 48, "scott/nine").id, "Superseded", "captain", askedAt);
    // Ready, but its crew is still working: not waiting on ship, so no link.
    prAsk(10, 49, "scott/ten");
    s.host.updateThread(await s.dispatch("BBPLUGINS-10"), { status: "active" });

    const byKey = new Map((await s.activeTasks()).tasks.map((t) => [t.key, t]));
    const by = (n: number) => byKey.get(`BBPLUGINS-${n}`);
    expect(by(1)?.sourceControl).toEqual({
      kind: "change",
      key: `gh:${REPO}:smsunarto:scott/new`,
      href: "/plugins/source-control/source-control/c/gh%253Asmsunarto%252Fbb-plugins%253Asmsunarto%253Ascott%252Fnew/overview",
      label: "PR #41",
    });
    expect(by(2)?.sourceControl).toEqual({
      kind: "external",
      href: `https://github.com/${REPO}/compare/main...${HEAD}`,
      label: "main...aaaaaaa",
    });
    expect(by(9)?.sourceControl).toMatchObject({ label: "PR #47" });
    // The GitHub PR comes from that same snapshot: the PR at the reviewed head, never an older
    // round's or another Captain's.
    for (const [n, num] of [
      [1, 41],
      [9, 47],
    ] as const)
      expect(by(n)?.pullRequests).toEqual([
        { number: num, url: `https://github.com/${REPO}/pull/${num}` },
      ]);
    // A direct ship has no PR.
    expect(by(2)).not.toHaveProperty("pullRequests");
    expect(by(10)?.crew?.state).toBe("working");
    const noLinks = (row: unknown) => {
      expect(row).not.toHaveProperty("sourceControl");
      expect(row).not.toHaveProperty("pullRequests");
    };
    for (const n of [3, 4, 5, 6, 7, 8, 10]) {
      const row = by(n);
      expect(row).toBeDefined();
      noLinks(row);
    }
    // The Overview's tasks read keeps its rows as they were.
    for (const t of (await s.tasks()).tasks) noLinks(t);
  });

  test("while watched, activeTasks polls only active statuses, refreshes activeTasksTag on active changes, and ignores backlog/todo edits", async () => {
    const s = await overviewHost();
    const backlog = s.own("BBPLUGINS-1", { status: "backlog", title: "Old backlog" });
    const active = s.own("BBPLUGINS-2", { status: "in_progress", title: "Active work" });

    await s.withWatch("activeTasks", async () => {
      const tags = s.trackTags();
      const callsBefore = s.host.tasks.calls.length;
      // Backlog change must not trigger activeTasks invalidation.
      Object.assign(backlog, { title: "Edited backlog", updatedAt: "2026-04-02T00:00:00.000Z" });
      await settle(150);
      expect(tags()).not.toContain(activeTasksTag(s.captainId));
      expect(tags()).not.toContain(crewTag(s.captainId));

      // Active task change invalidates activeTasksTag only, not crewTag.
      Object.assign(active, { status: "in_review", updatedAt: "2026-04-02T00:01:00.000Z" });
      await vi.waitFor(() => expect(tags()).toContain(activeTasksTag(s.captainId)));
      expect(tags()).not.toContain(crewTag(s.captainId));
      expectActiveListStatuses(s.host.tasks.calls.slice(callsBefore));
    });
  });
});
