import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import type { z } from "zod";
import { captainContract, crewTag, driveTag } from "../contract/rpc.ts";
import { readInside } from "./drive.ts";
import { DRIVE_WALK_MAX, listDrive } from "./overview.ts";
import {
  captainHost,
  captainSession,
  deferred,
  expectCliOk,
  makeShipSummary,
  newCaptain,
  openStoredAsk,
  report,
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
    failingCrew: async (key = "BBP-1") => {
      const task = host.addTask(key, { status: "in_progress" });
      const threadId = await dispatch(key);
      host.tasks.failing.add("crewSnapshot");
      expect(await tasks()).toMatchObject({ crewError: expect.stringContaining("crewSnapshot") });
      return { task, threadId };
    },
  });
}

const background = (activeBackgroundCommandCount: number) => ({
  activePlanModeCount: 0,
  activeBackgroundAgentCount: 0,
  activeWorkflowCount: 0,
  activeBackgroundCommandCount,
});

describe("tasks", () => {
  /** BBP-1 with an Implement and a Review thread, moved through its rounds a minute a step. */
  async function roundsHost() {
    const s = await overviewHost();
    const { host, captainId, dispatch, tasks, activeTasks } = s;
    writeDrive(host, captainId, "repos/BBP.md", "Repo: org/a");
    const task = host.addTask("BBP-1", { status: "in_progress" });
    const { store } = host.server;
    let at = host.now();
    const next = () => (host.setNow((at += 60_000)), at);
    const implement = await dispatch("BBP-1");
    return Object.assign(s, {
      task,
      next,
      implement,
      review: () => (next(), dispatch("BBP-1", "Review", ["--base-branch", "x"])),
      tell(thread: string) {
        store.setReportDue(thread, next());
        host.updateThread(thread, { status: "active" });
      },
      async reports(thread: string) {
        next();
        await report(host, "BBP-1", thread);
        host.updateThread(thread, { status: "idle" });
      },
      verdict: (value: "findings" | "passed", head = "a".repeat(40)) =>
        store.putVerdict(
          {
            taskId: task.id,
            taskKey: "BBP-1",
            field: "review",
            value,
            head,
            writtenAt: new Date(next()).toISOString(),
          },
          at,
        ),
      /** Who speaks for the task and what became of its review, the same in both lists. */
      async stands() {
        const [row] = (await tasks()).tasks;
        const [active] = (await activeTasks()).tasks;
        expect(active).toMatchObject({ crew: row!.crew });
        expect(active!.review).toBe(row!.review);
        return [row!.crew!.role, row!.crew!.state, row!.review ?? null];
      },
    });
  }

  test("a change crew updates after its review passed is not at its merge, whatever the user answered, until a new verdict", async () => {
    const s = await roundsHost();
    const { implement, stands, reports, tell, host, captainId } = s;
    await reports(implement);
    const review = await s.review();
    await reports(review);
    s.verdict("passed");
    expect(await stands()).toEqual(["Review", "idle", null]);
    const askShip = (head: string) =>
      openStoredAsk(
        host.server.store,
        captainId,
        { taskKey: "BBP-1", head, verdict: "passed", text: "Ship BBP-1?", askedAt: s.next() },
        host.tasks.tasks,
      ).id;
    const answer = (id: string, text: string) =>
      host.server.store.answerAsk(id, text, "user", s.next());

    const first = askShip("a".repeat(40));
    expect(await stands()).toEqual(["Review", "idle", null]);
    // The target moved: crew updates the branch, and the user answers for the head before it.
    tell(implement);
    expect(await stands()).toEqual(["Implement", "working", "reopened"]);
    answer(first, "Ship");
    expect(await stands()).toEqual(["Implement", "working", "reopened"]);
    // Its turn ended while its checks still run in the background.
    host.updateThread(implement, { status: "idle", activity: background(1) });
    expect(await stands()).toEqual(["Implement", "working", "reopened"]);
    host.updateThread(implement, { activity: background(0) });
    expect(await stands()).toEqual(["Implement", "idle", "reopened"]);
    // What still runs after its report is no work of the task's.
    host.updateThread(implement, { activity: background(1) });
    await reports(implement);
    expect(await stands()).toEqual(["Implement", "idle", "reopened"]);

    s.verdict("passed", "c".repeat(40));
    expect(await stands()).toEqual(["Implement", "idle", null]);
    const second = askShip("c".repeat(40));
    answer(second, "Hold");
    expect(await stands()).toEqual(["Implement", "idle", null]);
    answer(askShip("c".repeat(40)), "Ship");
    expect(await stands()).toEqual(["Implement", "idle", "approved"]);
  });

  test("a repo whose list fails is named, and the other repos' tasks stay", async () => {
    const s = await overviewHost();
    const { host } = s;
    const twoId = await newCaptain(host, "--name Both --repo bb-plugins --repo rampage".split(" "));
    const two = () => s.rpc<Listing>("tasks", { captainId: twoId });
    s.own("BBP-1", { status: "todo" }, twoId);
    const failed = host.tasks.projects.find((p) => p.prefix !== "BBP")!;
    s.own(`${failed.prefix}-1`, { status: "todo" }, twoId);
    host.tasks.failing.add(`listTasks:${failed.id}`);
    const listing = await two();
    expect(listing.tasks.map((t) => t.key)).toEqual(["BBP-1"]);
    expect(listing.unavailable).toEqual([failed.linkedBbProjectId]);
    // Every repo failing fails the read, so cached rows are labelled instead of emptied.
    const kept = host.tasks.projects.find((p) => p.prefix === "BBP");
    host.tasks.failing.add(`listTasks:${kept?.id}`);
    await expect(two()).rejects.toThrow();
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
    expectCliOk(await as(["drive", "write", "briefs/BBP-1.md", "--content", "# Brief"]));
    expect(tags()).toContain(driveTag(captainId));
  });
});

describe("the Tasks recheck & crew poll", () => {
  test("publishes task edits while a recovery probe is held, and the held probe serves the refresh", async () => {
    const s = await overviewHost({ crewPollMs: 60_000 });
    const { task, threadId } = await s.failingCrew();
    const gate = deferred();
    onTestFinished(() => gate.resolve());
    const snaps = () => s.callsOf("crewSnapshot").length;
    const refreshes = () => s.tagCount(crewTag(s.captainId));
    await s.withWatch("tasks", async () => {
      const [refreshed0, held] = [refreshes(), snaps()];
      s.host.crewSnapshotHold.gate = gate.promise;
      s.host.tasks.failing.delete("crewSnapshot");
      task.title = "Edited while crew is unavailable";
      await vi.waitFor(() => {
        expect(snaps()).toBeGreaterThan(held);
        expect(refreshes()).toBeGreaterThan(refreshed0);
      });
      const refreshed1 = refreshes();
      task.title = "Edited again while crew is unavailable";
      await vi.waitFor(() => expect(refreshes()).toBeGreaterThan(refreshed1));
      const refreshed = s.tasks();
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
    });
  });
});

describe("Drive bounds", () => {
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
});

describe("activeTasks banner read", () => {
  test("shows only tasks in progress or in review, and ranks errored and needs-input first", async () => {
    const s = await overviewHost();
    s.own("BBP-1", { status: "backlog" });
    s.own("BBP-2", { status: "todo" });
    for (const n of [3, 4, 6]) s.own(`BBP-${n}`, { status: "in_progress" });
    s.own("BBP-5", { status: "in_review", ...reviewed("h1") });
    s.host.updateThread(await s.dispatch("BBP-3"), { status: "active" });
    s.host.updateThread(await s.dispatch("BBP-4"), {
      status: "idle",
      hasPendingInteraction: true,
    });
    s.host.updateThread(await s.dispatch("BBP-6"), { status: "error" });

    const listing = await s.activeTasks();
    expect(listing.tasks.map((t) => t.key)).toEqual(["BBP-6", "BBP-4", "BBP-5", "BBP-3"]);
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
      return openStoredAsk(
        store,
        o.owner ?? s.captainId,
        {
          taskKey: `BBP-${n}`,
          head,
          verdict: "passed",
          shipData,
          text: `Ship BBP-${n}?`,
          askedAt: askedAt++,
        },
        s.host.tasks.tasks,
      );
    };
    const prAsk = (n: number, num: number, branch: string, head = HEAD, owner = s.captainId) =>
      openShip(n, { pr: [num, branch], head, owner });
    const ready = (n: number, head: string | null = HEAD) =>
      s.own(`BBP-${n}`, { status: "in_review", ...reviewed(head) });

    for (const n of [1, 2, 3, 4, 5, 9, 10]) ready(n);
    ready(7, "abc1234");
    ready(8, null);
    s.own("BBP-6", { status: "in_progress" });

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
    s.host.updateThread(await s.dispatch("BBP-10"), { status: "active" });

    const byKey = new Map((await s.activeTasks()).tasks.map((t) => [t.key, t]));
    const by = (n: number) => byKey.get(`BBP-${n}`);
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
});
