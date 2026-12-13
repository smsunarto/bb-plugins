import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  activeTasksTag,
  captainContract,
  crewTag,
  DRIVE_EXCERPT_BYTES,
  driveTag,
} from "../contract/rpc.ts";
import type { ShipSummary } from "../contract/ship.ts";
import { readInside } from "./drive.ts";
import { DRIVE_WALK_MAX, listDrive, TASKS_READ_MAX, TASKS_SHOWN, watchDrive } from "./overview.ts";
import { EMPTY_CHECKS } from "./ship-data.ts";
import {
  captainHost,
  captainSession,
  deferred,
  newCaptain,
  pendingInteraction,
  SERVER_HOST,
} from "../../test/test-host.ts";

type Listing = {
  tasks: {
    key: string;
    status: string;
    ready: boolean;
    crew: { threadId: string; role: string | null; state: string } | null;
    sourceControl?: unknown;
    pullRequests?: unknown;
  }[];
  total: number;
  truncated: boolean;
  crewError: string | null;
  unavailable: string[];
};
type Drive = {
  total: number;
  truncated: boolean;
  files: { path: string; name: string; folder: string | null; excerpt: string | null }[];
  folder: { hostId: string; path: string } | null;
};

const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
const SCAN_MS = 40;
const reviewed = (head: string | null = null) => ({
  fields: new Map([["review", { value: "passed", head, writtenAt: "2026-04-01T00:00:00.000Z" }]]),
});

function tempDir(prefix = "captain-drive-", real = false): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return real ? realpathSync(dir) : dir;
}

type WatchMethod = "tasks" | "crew" | "drive" | "activeTasks";

async function overviewHost(options: Parameters<typeof captainHost>[0] = {}) {
  const session = await captainSession(options);
  const { host, captainId, rpc, dispatch, invalidations } = session;
  const tasks = () => rpc<Listing>("tasks", { captainId });
  const drive = () => rpc<Drive>("drive", { captainId });
  const driveDir = join(host.storageRoot, captainId);
  const watch = (method: WatchMethod) =>
    host.harness.behavior.experimental_watchRpc(method, { input: { captainId } });
  const withWatch = async <T>(method: WatchMethod, fn: () => Promise<T>) => {
    const stop = watch(method);
    try {
      return await fn();
    } finally {
      stop();
    }
  };
  const callsOf = (method: string) => host.tasks.calls.filter((c) => c.method === method);
  const tagsSince = (before: number) => invalidations().slice(before);
  /** A task this Captain created: the Overview lists only its own tasks. */
  const own = (
    key: string,
    overrides: Parameters<typeof host.addTask>[1] & {
      fields?: Map<string, { value: string; head: string | null; writtenAt: string }>;
    } = {},
    owner = captainId,
  ) => {
    const { fields, ...taskOverrides } = overrides;
    const task = host.addTask(key, taskOverrides);
    host.server.store.recordTaskOwner({
      captainId: owner,
      taskId: task.id,
      taskKey: key,
      source: "created",
      at: 0,
    });
    // A verdict lives in Captain's `issue_verdicts`, as `bb captain verdict` writes it.
    for (const [field, verdict] of fields ?? []) {
      host.server.store.putVerdict({ taskId: task.id, taskKey: key, field, ...verdict }, 0);
    }
    return task;
  };
  const failingCrew = async (key = "BBPLUGINS-1") => {
    const task = host.addTask(key, { status: "in_progress" });
    const threadId = await dispatch(key);
    host.tasks.failing.add("crewSnapshot");
    expect(await tasks()).toMatchObject({ crewError: expect.stringContaining("crewSnapshot") });
    return { task, threadId };
  };
  return {
    ...session,
    tasks,
    drive,
    driveDir,
    watch,
    withWatch,
    callsOf,
    tagsSince,
    own,
    failingCrew,
  };
}

const shipSnapshot = (head: string, overrides: Partial<ShipSummary>): string =>
  JSON.stringify({
    path: "pr",
    head,
    mergeBase: null,
    targetBranch: "main",
    repo: "smsunarto/bb-plugins",
    crewBranch: null,
    pr: null,
    verdict: "passed",
    reviewRounds: 1,
    note: null,
    commits: [],
    commitsTruncated: false,
    files: [],
    filesTruncated: false,
    totalAdditions: 0,
    totalDeletions: 0,
    checks: EMPTY_CHECKS,
    checksCapturedAt: null,
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
    ...overrides,
  } satisfies ShipSummary);

function expectActiveListStatuses(calls: { method: string; input: unknown }[]) {
  const listCalls = calls.filter((c) => c.method === "listTasks");
  expect(listCalls.length).toBeGreaterThan(0);
  for (const call of listCalls) {
    expect((call.input as { statuses?: string[] }).statuses).toEqual(["in_progress", "in_review"]);
  }
}

describe("tasks", () => {
  test("open tasks of the Captain's repos, waiting on the user first, with their crew", async () => {
    const { host, dispatch, tasks, own } = await overviewHost();
    own("BBPLUGINS-1", { status: "backlog", updatedAt: "2026-01-05T00:00:00.000Z" });
    own("BBPLUGINS-2", { status: "todo", updatedAt: "2026-01-04T00:00:00.000Z" });
    host.addTask("BBPLUGINS-3", { status: "in_progress", updatedAt: "2026-01-01T00:00:00.000Z" });
    own("BBPLUGINS-4", { status: "in_progress", updatedAt: "2026-01-03T00:00:00.000Z" });
    host.addTask("BBPLUGINS-5", { status: "in_review" });
    own("BBPLUGINS-6", { status: "in_review", ...reviewed() });
    host.addTask("BBPLUGINS-7", { status: "done" });
    host.addTask("BBPLUGINS-8", { status: "canceled" });
    host.addTask("OTHER-1", { status: "in_review" });
    const busy = await dispatch("BBPLUGINS-3");
    const errored = await dispatch("BBPLUGINS-5");
    host.updateThread(busy, { status: "active" });
    host.updateThread(errored, { status: "error" });

    const listing = await tasks();
    expect(listing.tasks.map((task) => task.key)).toEqual([
      "BBPLUGINS-6",
      "BBPLUGINS-5",
      "BBPLUGINS-4",
      "BBPLUGINS-3",
      "BBPLUGINS-2",
      "BBPLUGINS-1",
    ]);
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
    const { host, dispatch, tasks, own } = await overviewHost();
    own("BBPLUGINS-1", { status: "in_progress" });
    host.setNow(10_000);
    const crew = await dispatch("BBPLUGINS-1");
    // Dispatch alone starts the clock.
    expect((await tasks()).tasks[0]?.crew).toMatchObject({ since: expect.any(Number) });
    host.server.store.setReportDue(crew, 20_000);
    expect((await tasks()).tasks[0]?.crew).toMatchObject({ since: 20_000, reportedAt: null });
    host.setNow(50_000);
    host.report("BBPLUGINS-1", crew, "Final: done");
    expect((await tasks()).tasks[0]?.crew).toMatchObject({ since: 50_000, reportedAt: 50_000 });
  });

  test("pages past Tasks' page size and ranks the whole set before taking the rows", async () => {
    const { tasks, callsOf, own } = await overviewHost();
    for (let i = 1; i <= 600; i += 1) own(`BBPLUGINS-${i}`, { status: "backlog" });
    own("BBPLUGINS-601", { status: "in_review", ...reviewed() });
    const listing = await tasks();
    expect(listing.tasks[0]).toMatchObject({ key: "BBPLUGINS-601", ready: true });
    expect(listing.tasks).toHaveLength(TASKS_SHOWN);
    expect(listing).toMatchObject({ total: 601, truncated: false });
    expect(callsOf("listTasks").length).toBeGreaterThan(1);
  });

  test("exactly a page of tasks is not truncated; more than the read bound is", async () => {
    const { tasks, own } = await overviewHost();
    for (let i = 1; i <= 100; i += 1) own(`BBPLUGINS-${i}`);
    expect(await tasks()).toMatchObject({ total: 100, truncated: false });
    for (let i = 101; i <= TASKS_READ_MAX + 1; i += 1) own(`BBPLUGINS-${i}`);
    expect(await tasks()).toMatchObject({ total: TASKS_READ_MAX, truncated: true });
  });

  test("restarts a stale continuation once and drops the abandoned page", async () => {
    const { host, tasks, callsOf, own } = await overviewHost();
    for (let i = 1; i <= 501; i += 1) own(`BBPLUGINS-${i}`);
    host.tasks.staleTaskPages = 1;
    await expect(tasks()).resolves.toMatchObject({ total: 501, truncated: false, unavailable: [] });
    expect(callsOf("listTasks").map(({ input }) => input)).toEqual([
      expect.not.objectContaining({ cursor: expect.anything() }),
      expect.objectContaining({ cursor: expect.any(String) }),
      expect.not.objectContaining({ cursor: expect.anything() }),
      expect.objectContaining({ cursor: expect.any(String) }),
    ]);

    host.tasks.staleTaskPages = 3;
    await expect(tasks()).rejects.toThrow(/task-list data changed/u);
    expect(host.tasks.staleTaskPages).toBe(1);
  });

  test("a failed crewSnapshot keeps the tasks and says the crew is unavailable", async () => {
    const { host, dispatch, tasks } = await overviewHost();
    host.addTask("BBPLUGINS-1", { status: "in_progress" });
    await dispatch("BBPLUGINS-1");
    expect((await tasks()).tasks[0]?.crew).not.toBeNull();
    host.tasks.failing.add("crewSnapshot");
    const listing = await tasks();
    expect(listing.tasks).toEqual([expect.objectContaining({ key: "BBPLUGINS-1", crew: null })]);
    expect(listing.crewError).toMatch(/crewSnapshot/u);
  });

  test("a repo whose list fails is named, and the other repos' tasks stay", async () => {
    const { host, rpc, own } = await overviewHost();
    const twoId = await newCaptain(host, [
      "--name",
      "Both",
      "--repo",
      "bb-plugins",
      "--repo",
      "rampage",
    ]);
    const two = () => rpc<Listing>("tasks", { captainId: twoId });
    own("BBPLUGINS-1", { status: "todo" }, twoId);
    const failed = host.tasks.projects.find((p) => p.prefix !== "BBPLUGINS");
    if (failed === undefined) throw new Error("no second project");
    own(`${failed.prefix}-1`, { status: "todo" }, twoId);
    host.tasks.failing.add(`listTasks:${failed.id}`);
    const listing = await two();
    expect(listing.tasks.map((task) => task.key)).toEqual(["BBPLUGINS-1"]);
    expect(listing.unavailable).toEqual([failed.name]);
    // Every repo failing fails the read, so cached rows are labelled instead of emptied.
    const kept = host.tasks.projects.find((p) => p.prefix === "BBPLUGINS");
    host.tasks.failing.add(`listTasks:${kept?.id}`);
    await expect(two()).rejects.toThrow(/listTasks/u);
  });

  test("an archived crew thread leaves its task without crew", async () => {
    const { host, dispatch, tasks } = await overviewHost();
    host.addTask("BBPLUGINS-1", { status: "in_progress" });
    const thread = await dispatch("BBPLUGINS-1");
    host.updateThread(thread, { archivedAt: 5_000 });
    expect((await tasks()).tasks).toEqual([expect.objectContaining({ crew: null })]);
  });

  test("fails while Tasks is down, so the section says it could not load", async () => {
    const { host, tasks } = await overviewHost();
    host.addTask("BBPLUGINS-1");
    host.tasks.down = true;
    await expect(tasks()).rejects.toThrow(/scott-tasks/u);
  });

  test("shares the banner crew read's tag, so every crew refresh reaches it", () => {
    const input = { captainId: "thr_captain" };
    const tags = (method: "crew" | "tasks" | "drive") =>
      (captainContract[method].tags as (read: typeof input) => string[])(input);
    expect(tags("tasks")).toEqual(tags("crew"));
    expect(tags("drive")).toEqual([driveTag("thr_captain")]);
  });
});

describe("drive", () => {
  test("top-level rules and notes first, then the most recently changed, with excerpts", async () => {
    const { drive, driveDir } = await overviewHost();
    mkdirSync(join(driveDir, "briefs"), { recursive: true });
    mkdirSync(join(driveDir, ".cache"), { recursive: true });
    writeFileSync(join(driveDir, "briefs", "OLD.md"), "# Old brief");
    writeFileSync(join(driveDir, "briefs", "NEW.md"), "# New brief\n\nBody");
    writeFileSync(join(driveDir, "shot.png"), Buffer.from([0x89, 0x50]));
    writeFileSync(join(driveDir, ".cache", "x.md"), "hidden");
    writeFileSync(join(driveDir, ".CREW.md.abc.tmp"), "temp");
    utimesSync(join(driveDir, "briefs", "OLD.md"), 1_000, 1_000);
    utimesSync(join(driveDir, "briefs", "NEW.md"), 3_000, 3_000);
    utimesSync(join(driveDir, "shot.png"), 2_000, 2_000);

    const result = await drive();
    const names = result.files.map((file) => file.path);
    expect(names.slice(0, 3)).toEqual(["CAPTAIN.md", "CREW.md", "NOTES.md"]);
    expect(names.slice(3)).toEqual(["briefs/NEW.md", "shot.png", "briefs/OLD.md"]);
    expect(result.total).toBe(6);
    expect(result.files[3]).toMatchObject({
      name: "NEW.md",
      folder: "briefs",
      excerpt: "# New brief\n\nBody",
    });
    expect(result.files[4]).toMatchObject({ folder: null, excerpt: null });
    expect(result.folder).toEqual({ hostId: SERVER_HOST, path: driveDir });
  });

  test("a CLI write refreshes the Drive read", async () => {
    const { as, captainId, invalidations, tagsSince } = await overviewHost();
    const before = invalidations().length;
    expect(
      (await as(["drive", "write", "briefs/BBPLUGINS-1.md", "--content", "# Brief"])).exitCode,
    ).toBe(0);
    expect(tagsSince(before)).toContain(driveTag(captainId));
  });
});

describe("crew status changes", () => {
  test("a crew thread going active refreshes the read, which then shows it working", async () => {
    const { host, dispatch, captainId, tasks, invalidations, tagsSince } = await overviewHost();
    host.addTask("BBPLUGINS-2", { status: "in_progress" });
    const second = await dispatch("BBPLUGINS-2");
    host.updateThread(second, { status: "idle" });
    const state = async () => (await tasks()).tasks[0]?.crew?.state;
    expect(await state()).toBe("idle");

    const before = invalidations().length;
    const active = host.updateThread(second, { status: "active" });
    await host.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ ...active, parentThreadId: captainId }),
    } as never);
    expect(tagsSince(before)).toContain(crewTag(captainId));
    expect(await state()).toBe("working");
  });
});

describe("the shared crew read", () => {
  test("the banner's interaction read starts while Tasks answers, and the Overview shares the crew read", async () => {
    const { host, captainId, dispatch, rpc, tasks, callsOf } = await overviewHost();
    host.addTask("BBPLUGINS-2");
    const blocked = await dispatch("BBPLUGINS-2");
    host.updateThread(blocked, { status: "idle", hasPendingInteraction: true });
    host.interactions.set(blocked, [pendingInteraction(blocked, "int_1")]);
    const hold = deferred();
    host.crewSnapshotHold.gate = hold.promise;
    host.interactionReads.length = 0;
    const before = callsOf("crewSnapshot").length;
    const banner = rpc("crew", { captainId });
    const overview = tasks();
    await settle();
    // Tasks has not answered, yet the read that needs only the threads ran.
    expect(host.interactionReads).toEqual([blocked]);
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

describe("the Tasks recheck", () => {
  test("refreshes when only the count changes from exact to truncated", async () => {
    const { host, captainId, tasks, invalidations, tagsSince, withWatch, own } =
      await overviewHost();
    for (let i = 1; i <= TASKS_READ_MAX; i += 1) own(`BBPLUGINS-${i}`);
    expect(await tasks()).toMatchObject({ total: TASKS_READ_MAX, truncated: false });
    await withWatch("tasks", async () => {
      await settle();
      const before = invalidations().length;
      host.addTask(`BBPLUGINS-${TASKS_READ_MAX + 1}`);
      await vi.waitFor(() => expect(tagsSince(before)).toContain(crewTag(captainId)));
      expect(await tasks()).toMatchObject({ total: TASKS_READ_MAX, truncated: true });
    });
  });

  test.each([
    ["refreshes the missing crew link when crewSnapshot alone recovers", false],
    ["a successful Retry broadcasts recovery to other watchers", true],
  ] as const)("%s", async (_label, manualRetry) => {
    const { host, captainId, tasks, invalidations, tagsSince, withWatch, failingCrew } =
      await overviewHost(manualRetry ? { tasksPollMs: 60_000 } : {});
    const { threadId } = await failingCrew();
    await withWatch("tasks", async () => {
      await settle();
      const before = invalidations().length;
      host.tasks.failing.delete("crewSnapshot");
      if (!manualRetry) {
        await vi.waitFor(() => expect(tagsSince(before)).toContain(crewTag(captainId)));
      }
      expect(await tasks()).toMatchObject({
        crewError: null,
        tasks: [expect.objectContaining({ crew: expect.objectContaining({ threadId }) })],
      });
      if (manualRetry) {
        expect(tagsSince(before)).toEqual([crewTag(captainId)]);
        await tasks();
        expect(tagsSince(before)).toEqual([crewTag(captainId)]);
      }
    });
  });

  test("publishes task edits while a recovery probe is held and shares that probe", async () => {
    const { host, captainId, tasks, invalidations, tagsSince, callsOf, withWatch, failingCrew } =
      await overviewHost({ crewPollMs: 60_000 });
    const { task, threadId } = await failingCrew();
    const gate = deferred();
    const snapshots = () => callsOf("crewSnapshot").length;
    const pages = () => callsOf("listTasks").length;
    const tag = crewTag(captainId);
    try {
      await withWatch("tasks", async () => {
        await settle();
        const before = invalidations().length;
        const held = snapshots() + 1;
        host.crewSnapshotHold.gate = gate.promise;
        host.tasks.failing.delete("crewSnapshot");
        task.title = "Edited while crew is unavailable";
        await vi.waitFor(() => {
          expect(snapshots()).toBe(held);
          expect(tagsSince(before)).toEqual([tag]);
        });
        task.title = "Edited again while crew is unavailable";
        await vi.waitFor(() => expect(tagsSince(before)).toEqual([tag, tag]));

        const beforeRefresh = pages();
        const refreshed = tasks();
        await vi.waitFor(() => expect(pages()).toBeGreaterThan(beforeRefresh));
        expect(snapshots()).toBe(held);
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
        expect(snapshots()).toBe(held);
        expect(tagsSince(before)).toEqual([tag, tag, tag]);
      });
    } finally {
      gate.resolve();
    }
  });

  test("refreshes from a new snapshot when a task edit overtakes an ordinary crew read", async () => {
    const { host, dispatch, captainId, tasks, invalidations, tagsSince, callsOf, withWatch, own } =
      await overviewHost({ crewPollMs: 60_000 });
    host.addTask("BBPLUGINS-1", { status: "in_progress" });
    const threadId = await dispatch("BBPLUGINS-1");
    expect(await tasks()).toMatchObject({ crewError: null });
    const held = deferred();
    const snapshots = () => callsOf("crewSnapshot").length;
    try {
      await withWatch("tasks", async () => {
        await settle();
        const before = snapshots();
        const notice = invalidations().length;
        host.crewSnapshotHold.afterCapture = held.promise;
        const original = tasks();
        await vi.waitFor(() => expect(snapshots()).toBe(before + 1));
        host.crewSnapshotHold.afterCapture = null;
        const added = own("BBPLUGINS-2", { status: "in_progress" });
        host.attach(added.id, threadId, "Captain Implement");
        await vi.waitFor(() => expect(tagsSince(notice)).toContain(crewTag(captainId)));

        const refreshed = tasks();
        await vi.waitFor(() => expect(snapshots()).toBe(before + 2));
        held.resolve();
        const listing = await refreshed;
        expect(listing.crewError).toBeNull();
        expect(listing.tasks.find((task) => task.key === added.key)?.crew?.threadId).toBe(threadId);
        await original;
      });
    } finally {
      held.resolve();
    }
  });

  test("a task changed in Tasks refreshes a watched tasks read, and stops when unwatched", async () => {
    const { captainId, invalidations, tagsSince, watch, own } = await overviewHost({
      crewPollMs: 60_000,
    });
    const task = own("BBPLUGINS-1", { status: "todo" });
    const stop = watch("tasks");
    await settle();
    const before = invalidations().length;
    task.status = "in_progress";
    task.updatedAt = new Date(Date.now() + 1_000).toISOString();
    await settle(200);
    expect(tagsSince(before)).toContain(crewTag(captainId));
    stop();
    await settle();
    const after = invalidations().length;
    task.status = "in_review";
    await settle(200);
    expect(tagsSince(after)).not.toContain(crewTag(captainId));
  });

  test("Tasks going down and coming back each refresh the read, with nothing else changed", async () => {
    const { host, captainId, invalidations, withWatch } = await overviewHost({
      crewPollMs: 60_000,
    });
    host.addTask("BBPLUGINS-1", { status: "todo" });
    const refreshes = () => invalidations().filter((tag) => tag === crewTag(captainId)).length;
    await withWatch("tasks", async () => {
      await settle();
      const before = refreshes();
      host.tasks.down = true;
      await settle(200);
      const down = refreshes();
      expect(down).toBe(before + 1);
      host.tasks.down = false;
      await settle(200);
      expect(refreshes()).toBe(down + 1);
    });
  });
});

describe("the crew poll", () => {
  test("the banner's and the Overview's watched reads share one poll per Captain", async () => {
    // A poll interval far longer than the test: each running loop polls exactly once.
    const { host, captainId, watch } = await overviewHost({ crewPollMs: 60_000 });
    const polls = () => host.threadLists.filter((parent) => parent === captainId).length;
    const start = polls();
    const banner = watch("crew");
    const overview = watch("tasks");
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
    expect((await as(["drive", "write", "briefs/BIG.md", "--content", big])).exitCode).toBe(0);
    const card = (await drive()).files.find((file) => file.path === "briefs/BIG.md");
    expect(Buffer.byteLength(card?.excerpt ?? "")).toBeLessThanOrEqual(DRIVE_EXCERPT_BYTES);
    expect(card?.excerpt?.startsWith("# Big brief")).toBe(true);
    expect(card?.excerpt?.endsWith("\uFFFD")).toBe(false);
  });

  test("an excerpt is at most the cap and never splits a character, keeping a literal U+FFFD", () => {
    const dir = tempDir("captain-drive-", true);
    const file = join(dir, "x.md");
    writeFileSync(file, "ab".repeat(30_000) + "é".repeat(1_000));
    expect(readInside(dir, file, 1_200)).toBe("ab".repeat(600));
    writeFileSync(file, `a${"é".repeat(2_000)}`);
    const head = readInside(dir, file, 1_200) ?? "";
    expect(Buffer.byteLength(head)).toBeLessThanOrEqual(1_200);
    expect(head).toBe(`a${"é".repeat(599)}`);
    // 1,196 + 3 bytes of U+FFFD fill 1,199; the 4-byte emoji does not fit.
    writeFileSync(file, `${"a".repeat(1_196)}\uFFFD🙂 and more`);
    expect(readInside(dir, file, 1_200)).toBe(`${"a".repeat(1_196)}\uFFFD`);
  });

  test("an excerpt reads only a regular file inside the Drive: no final link, no outside folder, no FIFO", () => {
    const root = tempDir("captain-drive-", true);
    const drive = join(root, "drive");
    const outside = join(root, "outside");
    mkdirSync(drive);
    mkdirSync(outside);
    writeFileSync(join(outside, "SECRET.md"), "# secret");
    writeFileSync(join(drive, "NOTES.md"), "# notes");
    symlinkSync(join(outside, "SECRET.md"), join(drive, "link.md"));
    symlinkSync(outside, join(drive, "out"));
    execFileSync("mkfifo", [join(drive, "pipe.md")]);
    expect(readInside(drive, join(drive, "NOTES.md"), 1_200)).toBe("# notes");
    for (const bad of ["link.md", join("out", "SECRET.md"), "pipe.md"]) {
      expect(readInside(drive, join(drive, bad), 1_200)).toBeNull();
    }
  });

  test("a Drive that is itself a symlink out of thread storage lists nothing and offers no folder", async () => {
    const { drive, driveDir } = await overviewHost();
    const outside = tempDir("captain-outside-");
    writeFileSync(join(outside, "SECRET.md"), "# secret");
    rmSync(driveDir, { recursive: true, force: true });
    symlinkSync(outside, driveDir);
    expect(await drive()).toEqual({ total: 0, truncated: false, files: [], folder: null });
    expect(listDrive(driveDir).files).toEqual([]);
  });

  test("symlinks are never followed, and a symlink loop does not hang the walk", () => {
    const dir = tempDir();
    const outside = tempDir("captain-outside-");
    writeFileSync(join(outside, "secret.md"), "# not the Drive's");
    writeFileSync(join(dir, "NOTES.md"), "# Notes");
    symlinkSync(outside, join(dir, "outdir"));
    symlinkSync(join(outside, "secret.md"), join(dir, "linked.md"));
    symlinkSync(".", join(dir, "a"));
    symlinkSync(".", join(dir, "b"));
    expect(listDrive(dir)).toMatchObject({
      files: [expect.objectContaining({ path: "NOTES.md" })],
      truncated: false,
    });
  });

  test("the walk stops at its bound and says so; an unreadable folder skips only itself", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "CREW.md"), "# Crew");
    mkdirSync(join(dir, "locked"));
    writeFileSync(join(dir, "locked", "x.md"), "x");
    chmodSync(join(dir, "locked"), 0o000);
    expect(listDrive(dir).files.map((file) => file.path)).toEqual(["CREW.md"]);
    chmodSync(join(dir, "locked"), 0o755);

    mkdirSync(join(dir, "many"));
    for (let i = 0; i < DRIVE_WALK_MAX + 100; i += 1)
      writeFileSync(join(dir, "many", `${i}.md`), "");
    const listed = listDrive(dir);
    expect(listed.truncated).toBe(true);
    expect(listed.files.length).toBeLessThan(DRIVE_WALK_MAX);
    // Breadth first: the top-level files are read before the big folder.
    expect(listed.files[0]?.path).toBe("CREW.md");
  });
});

describe("Drive scan", () => {
  const scanned = (scanFn: () => Promise<string>) => {
    let changes = 0;
    // A scan's baseline, kept as the registry keeps it.
    let base: string | undefined;
    const abort = new AbortController();
    const done = watchDrive({
      baseline: () => base,
      setBaseline: (sig) => {
        base = sig ?? undefined;
      },
      scan: scanFn,
      signal: abort.signal,
      onChange: () => {
        changes += 1;
      },
      scanMs: SCAN_MS,
    });
    const stop = async () => {
      abort.abort();
      await done;
    };
    onTestFinished(stop);
    return { changes: () => changes, abort, done, stop };
  };
  const scanDir = (dir: string) => scanned(async () => listDrive(dir).signature);
  /** One scan period and a margin. */
  const oneScan = () => settle(SCAN_MS + 30);

  test("a file edit is picked up within one scan, and nothing else is pushed", async () => {
    const dir = tempDir("captain-scan-");
    writeFileSync(join(dir, "NOTES.md"), "one");
    const scan = scanDir(dir);
    await oneScan();
    expect(scan.changes()).toBe(0);
    writeFileSync(join(dir, "NOTES.md"), "one, edited");
    await oneScan();
    expect(scan.changes()).toBe(1);
    await oneScan();
    expect(scan.changes()).toBe(1);
  });

  test("a folder replaced at the same path is picked up within one scan, and so are later edits in it", async () => {
    const dir = tempDir("captain-scan-");
    mkdirSync(join(dir, "briefs"));
    writeFileSync(join(dir, "briefs", "a.md"), "a");
    const scan = scanDir(dir);
    renameSync(join(dir, "briefs"), join(dir, ".old-briefs"));
    mkdirSync(join(dir, "briefs"));
    writeFileSync(join(dir, "briefs", "a.md"), "a");
    await oneScan();
    expect(scan.changes()).toBe(1);
    writeFileSync(join(dir, "briefs", "b.md"), "b");
    await oneScan();
    expect(scan.changes()).toBe(2);
  });

  test("an edit in the last of 280 folders is picked up within one scan", async () => {
    const dir = tempDir("captain-scan-");
    for (let i = 0; i < 280; i += 1) mkdirSync(join(dir, `f${String(i).padStart(3, "0")}`));
    expect(listDrive(dir).truncated).toBe(false);
    writeFileSync(join(dir, "f279", "deep.md"), "one");
    const scan = scanDir(dir);
    writeFileSync(join(dir, "f279", "deep.md"), "one, edited");
    await oneScan();
    expect(scan.changes()).toBe(1);
  });

  test("a CLI write refreshes at once, and the next scans push nothing for it", async () => {
    const { as, captainId, drive, invalidations, withWatch } = await overviewHost();
    const writes = () => invalidations().filter((tag) => tag === driveTag(captainId)).length;
    await withWatch("drive", async () => {
      await drive();
      await settle();
      const before = writes();
      await as(["drive", "write", "briefs/B.md", "--content", "# B"]);
      expect(writes() - before).toBe(1);
      await settle(200);
      expect(writes() - before).toBe(1);
    });
  });

  test("another client's own read does not hide an edit from the watching Overview", async () => {
    const { captainId, driveDir, drive, invalidations, tagsSince, withWatch } =
      await overviewHost();
    await withWatch("drive", async () => {
      await drive();
      await settle(100);
      const before = invalidations().length;
      writeFileSync(join(driveDir, "NOTES.md"), "# Notes\n\nEdited by hand");
      // A second client reads the Drive on its own before the next scan.
      await drive();
      await settle(200);
      expect(tagsSince(before)).toContain(driveTag(captainId));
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

  test("while watched, a direct edit refreshes the Drive read; unwatched, nothing does", async () => {
    const { captainId, driveDir, drive, invalidations, tagsSince, watch } = await overviewHost();
    const stop = watch("drive");
    await drive();
    const before = invalidations().length;
    writeFileSync(join(driveDir, "NOTES.md"), "# Notes\n\nEdited by hand");
    await settle(200);
    expect(tagsSince(before)).toContain(driveTag(captainId));
    stop();
    await drive();
    await settle();
    const after = invalidations().length;
    writeFileSync(join(driveDir, "NOTES.md"), "# Notes\n\nAgain");
    await settle(200);
    expect(tagsSince(after)).not.toContain(driveTag(captainId));
  });
});

describe("activeTasks banner read", () => {
  test("queries only in_progress and in_review statuses and ranks errored and needs-input first", async () => {
    const { host, dispatch, captainId, rpc, own } = await overviewHost();
    own("BBPLUGINS-1", { status: "backlog" });
    own("BBPLUGINS-2", { status: "todo" });
    own("BBPLUGINS-3", { status: "in_progress" });
    own("BBPLUGINS-4", { status: "in_progress" });
    own("BBPLUGINS-5", { status: "in_review", ...reviewed("h1") });
    own("BBPLUGINS-6", { status: "in_progress" });

    host.updateThread(await dispatch("BBPLUGINS-3"), { status: "active" });
    host.updateThread(await dispatch("BBPLUGINS-4"), {
      status: "idle",
      hasPendingInteraction: true,
    });
    host.updateThread(await dispatch("BBPLUGINS-6"), { status: "error" });

    const callsBefore = host.tasks.calls.length;
    const listing = await rpc<Listing>("activeTasks", { captainId });
    expectActiveListStatuses(host.tasks.calls.slice(callsBefore));
    expect(listing.tasks.map((task) => task.key)).toEqual([
      "BBPLUGINS-6",
      "BBPLUGINS-4",
      "BBPLUGINS-5",
      "BBPLUGINS-3",
    ]);
    expect(listing.total).toBe(4);
  });

  test("a ready task carries the link to its change from the newest ship ask at its reviewed head", async () => {
    const { host, captainId, dispatch, rpc, tasks, own } = await overviewHost();
    const HEAD = "a".repeat(40);
    const OLD = "b".repeat(40);
    let askedAt = 1_000;
    const shipAsk = (owner: string, taskKey: string, head: string, shipData: string | null) =>
      host.server.store.openAsk({
        captainId: owner,
        taskKey,
        kind: "ship",
        head,
        verdict: "passed",
        shipData,
        text: `Ship ${taskKey}?`,
        detail: "",
        options: ["Ship", "Hold"],
        askedAt: askedAt++,
      });
    const prAsk = (n: number, number: number, headBranch: string, head = HEAD, owner = captainId) =>
      shipAsk(
        owner,
        `BBPLUGINS-${n}`,
        head,
        shipSnapshot(head, {
          path: "pr",
          pr: {
            number,
            title: "Change",
            url: `https://github.com/smsunarto/bb-plugins/pull/${number}`,
            state: "open",
            baseBranch: "main",
            headSha: head,
            headBranch,
            headOwner: "smsunarto",
          },
        }),
      );
    const readyTask = (n: number, head: string | null = HEAD) =>
      own(`BBPLUGINS-${n}`, { status: "in_review", ...reviewed(head) });

    for (const [n, head] of [
      [1, HEAD],
      [2, HEAD],
      [3, HEAD],
      [4, HEAD],
      [5, HEAD],
      [7, "abc1234"],
      [8, null],
      [9, HEAD],
      [10, HEAD],
    ] as const) {
      readyTask(n, head);
    }
    own("BBPLUGINS-6", { status: "in_progress" });

    prAsk(1, 40, "scott/old");
    // Another Captain's newer ask on the same task is not this Captain's change.
    prAsk(1, 99, "scott/other", HEAD, "thr_other");
    // The newest of this Captain's asks wins, answered or not.
    host.server.store.answerAsk(prAsk(1, 41, "scott/new").id, "Hold", "user", askedAt);
    shipAsk(captainId, "BBPLUGINS-2", HEAD, shipSnapshot(HEAD, { path: "direct" }));
    // Its only ship ask covers an older head: no link to a change review moved past.
    prAsk(3, 43, "scott/three", OLD);
    // Ready with no ship ask, and a ship ask with no snapshot: no link.
    shipAsk(captainId, "BBPLUGINS-5", HEAD, null);
    // Not ready: no link even with a ship ask on record.
    prAsk(6, 44, "scott/six");
    // A review with a short or no head names no change: no link, never an ask at another head.
    prAsk(7, 45, "scott/seven");
    prAsk(8, 46, "scott/eight");
    // A superseded ask is skipped for the newest one still standing at the head.
    prAsk(9, 47, "scott/nine-kept");
    host.server.store.answerAsk(prAsk(9, 48, "scott/nine").id, "Superseded", "captain", askedAt);
    // Ready, but its crew is still working: not waiting on ship, so no link.
    prAsk(10, 49, "scott/ten");
    host.updateThread(await dispatch("BBPLUGINS-10"), { status: "active" });

    const byKey = new Map(
      (await rpc<Listing>("activeTasks", { captainId })).tasks.map((task) => [task.key, task]),
    );
    expect(byKey.get("BBPLUGINS-1")?.sourceControl).toEqual({
      kind: "change",
      key: "gh:smsunarto/bb-plugins:smsunarto:scott/new",
      href: "/plugins/source-control/source-control/c/gh%253Asmsunarto%252Fbb-plugins%253Asmsunarto%253Ascott%252Fnew/overview",
      label: "PR #41",
    });
    expect(byKey.get("BBPLUGINS-2")?.sourceControl).toEqual({
      kind: "external",
      href: `https://github.com/smsunarto/bb-plugins/compare/main...${HEAD}`,
      label: "main...aaaaaaa",
    });
    expect(byKey.get("BBPLUGINS-9")?.sourceControl).toMatchObject({ label: "PR #47" });
    // The GitHub PR comes from that same snapshot: the PR at the reviewed head, never an older
    // round's or another Captain's.
    for (const [key, num] of [
      ["BBPLUGINS-1", 41],
      ["BBPLUGINS-9", 47],
    ] as const) {
      expect(byKey.get(key)?.pullRequests).toEqual([
        { number: num, url: `https://github.com/smsunarto/bb-plugins/pull/${num}` },
      ]);
    }
    // A direct ship has no PR.
    expect(byKey.get("BBPLUGINS-2")).not.toHaveProperty("pullRequests");
    expect(byKey.get("BBPLUGINS-10")?.crew?.state).toBe("working");
    for (const n of [3, 4, 5, 6, 7, 8, 10]) {
      const row = byKey.get(`BBPLUGINS-${n}`);
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty("sourceControl");
      expect(row).not.toHaveProperty("pullRequests");
    }

    // The Overview's tasks read keeps its rows as they were.
    for (const task of (await tasks()).tasks) {
      expect(task).not.toHaveProperty("sourceControl");
      expect(task).not.toHaveProperty("pullRequests");
    }
  });

  test("while watched, activeTasks polls only active statuses, refreshes activeTasksTag on active changes, and ignores backlog/todo edits", async () => {
    const { host, captainId, invalidations, tagsSince, withWatch, own } = await overviewHost();
    const backlog = own("BBPLUGINS-1", { status: "backlog", title: "Old backlog" });
    const active = own("BBPLUGINS-2", { status: "in_progress", title: "Active work" });

    await withWatch("activeTasks", async () => {
      await settle();
      const before = invalidations().length;
      const callsBefore = host.tasks.calls.length;
      // Backlog change must not trigger activeTasks invalidation.
      backlog.title = "Edited backlog";
      backlog.updatedAt = "2026-04-02T00:00:00.000Z";
      await settle(150);
      expect(tagsSince(before)).not.toContain(activeTasksTag(captainId));
      expect(tagsSince(before)).not.toContain(crewTag(captainId));

      // Active task change invalidates activeTasksTag only, not crewTag.
      active.status = "in_review";
      active.updatedAt = "2026-04-02T00:01:00.000Z";
      await vi.waitFor(() => expect(tagsSince(before)).toContain(activeTasksTag(captainId)));
      expect(tagsSince(before)).not.toContain(crewTag(captainId));
      expectActiveListStatuses(host.tasks.calls.slice(callsBefore));
    });
  });
});
