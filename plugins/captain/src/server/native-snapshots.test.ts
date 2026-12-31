import { run } from "../../test/run.ts";
import { problem } from "./native-snapshots.ts";
import { TasksError } from "./tasks-client.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { crewSpawns, pendingInteraction, seedIssueThread } from "../../test/test-host.ts";
import {
  otherScope,
  refusal,
  sha256,
  sleep,
  task,
  uuid,
  v2Session,
} from "../../test/tasks-v2-fake.ts";
import { buildReviewLink } from "../core/ship.ts";
import { linearUrl } from "../core/task-url.ts";
import { retryReports } from "./reports.ts";
import { encodeCursor } from "./status.ts";

const setup = (opts = {}) => v2Session({ clearCalls: true, ...opts });

async function openPair() {
  const s = await setup();
  const other = await otherScope(s.host);
  s.v2.calls = [];
  const pending = s.v2.defer("v2WatchChanges");
  const first = new AbortController(),
    second = new AbortController(),
    notify = vi.fn();
  s.snapshots.watch(s.scope, first.signal, notify);
  s.snapshots.watch(other, second.signal, notify);
  const stop = () => {
    first.abort();
    second.abort();
  };
  await vi.waitFor(() => expect(s.v2.calls).toContain("v2WatchChanges"));
  return { ...s, other, pending, first, second, notify, stop };
}

test("four readers share a single fill and poll; a last release stops the delayed host", async () => {
  const { v2, host, captainId, capRpc } = await setup();
  await host.reload(); // Start cold after plan() populated the workflow cache.
  v2.calls = [];
  const wait = v2.defer("v2WatchChanges");
  const stops = ["tasks", "activeTasks", "crew", "crewRoster"].map((m) =>
    host.currentHarness().behavior.experimental_watchRpc(m, { input: { captainId } }),
  );
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    await Promise.all(["tasks", "activeTasks", "tasks"].map(capRpc));
    for (const m of ["v2WatchChanges", "v2ListTasks", "v2ListTeams", "v2GetStateMap"])
      expect(v2.callsOf(m)).toHaveLength(1);
  } finally {
    for (const stop of stops) stop();
    wait.resolve({ ...v2.success, kind: "unchanged" });
  }
});

test("a capped team keeps owned rows beyond 2000 available by ID, excluding archived and trashed", async () => {
  const { v2, snapshots, scope, own, ok } = await setup();
  v2.tasks = Array.from({ length: 2003 }, (_, i) => ({
    ...task(i + 3),
    sortOrder: i,
    trashed: i === 2001,
    archivedAt: i === 2002 ? "2026-01-01" : null,
  }));
  for (const row of v2.tasks.slice(2000)) own(row.id, row.key);
  const page = await snapshots.read(scope);
  expect(page.items).toHaveLength(2000);
  expect(page).toMatchObject({ truncated: true, snapshot: { complete: false } });
  const result = await ok("task list --json");
  expect(JSON.parse(result.stdout).tasks).toMatchObject([
    { key: "BBP-2003", url: v2.tasks[2000]!.url },
  ]);
});

test("a team Tasks is still loading is read again in seconds, tells viewers nothing until it is in, and in the end counts as failed", async () => {
  const { v2, snapshots, scope } = await setup();
  const stop = new AbortController();
  const notify = vi.fn();
  v2.fail("v2ListTasks", "warming");
  vi.useFakeTimers();
  try {
    snapshots.watch(scope, stop.signal, notify);
    await expect(snapshots.read(scope)).rejects.toMatchObject({ cause: { code: "warming" } });
    await vi.advanceTimersByTimeAsync(10_000);
    // Read again five times, from Tasks' memory: no other call, and no crew read by id.
    expect(v2.callsOf("v2ListTasks")).toHaveLength(6);
    expect(new Set(v2.calls)).toEqual(
      new Set(["version", "v2ListTeams", "v2GetStateMap", "v2ListTasks"]),
    );
    expect(notify).not.toHaveBeenCalled();
    // After a minute it is an outage: told once, and back to one probe every 30 s.
    await vi.advanceTimersByTimeAsync(52_000);
    expect(notify).toHaveBeenCalledTimes(1);
    const probes = v2.callsOf("v2ListTasks").length;
    await vi.advanceTimersByTimeAsync(27_000);
    expect(v2.callsOf("v2ListTasks")).toHaveLength(probes);

    v2.overrides.delete("v2ListTasks");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(notify).toHaveBeenCalledTimes(2);
    expect((await snapshots.read(scope)).snapshot.freshness).toBe("current");
  } finally {
    stop.abort();
    vi.useRealTimers();
  }
});

test("a Tasks restart behind open viewers tells them once when rows go stale and once at the end", async () => {
  const { v2, snapshots, scope } = await setup();
  const stop = new AbortController();
  const notify = vi.fn();
  vi.useFakeTimers();
  try {
    snapshots.watch(scope, stop.signal, notify);
    await vi.advanceTimersByTimeAsync(100);
    expect((await snapshots.read(scope)).snapshot.freshness).toBe("current");
    notify.mockClear();
    v2.overrides.set("v2WatchChanges", () => ({ ...v2.success, kind: "reset" }));
    v2.fail("v2ListTasks", "warming");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(notify).toHaveBeenCalledTimes(1);
    expect((await snapshots.read(scope)).snapshot.freshness).toBe("stale");
    const teams = v2.callsOf("v2ListTeams").length;
    const tries = v2.callsOf("v2ListTasks").length;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(v2.callsOf("v2ListTeams")).toHaveLength(teams);
    expect(v2.callsOf("v2ListTasks").length).toBeGreaterThanOrEqual(tries + 19);

    v2.overrides.clear();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(notify).toHaveBeenCalledTimes(2);
    expect((await snapshots.read(scope)).snapshot.freshness).toBe("current");
  } finally {
    stop.abort();
    vi.useRealTimers();
  }
});

test("tasks answer loading while Tasks loads them or their crew, and any other failure still fails", async () => {
  const { v2, capRpc, dispatch, captainId, invalidations } = await setup();
  await dispatch("BBP-4");
  const loading = { tasks: [], crewError: null, unavailable: [], loading: true };
  v2.fail("v2ListTasks", "warming");
  v2.fail("v2CrewSnapshot", "warming");
  expect(await capRpc()).toMatchObject(loading);
  expect(await capRpc("activeTasks")).toMatchObject(loading);
  v2.fail("v2ListTasks", "offline");
  await expect(capRpc()).rejects.toThrow(/offline/u);
  await expect(capRpc("activeTasks")).rejects.toThrow(/offline/u);

  // The tasks are in, the crew on them not yet.
  v2.overrides.delete("v2ListTasks");
  expect(await capRpc()).toMatchObject(loading);
  expect(await capRpc("activeTasks")).toMatchObject(loading);
  const before = invalidations().length;
  v2.overrides.delete("v2CrewSnapshot");
  await vi.waitFor(() => expect(invalidations().slice(before)).toContain("crew:" + captainId), {
    timeout: 4_000,
  });
  const loaded = await capRpc();
  expect(loaded).toMatchObject({ total: 1, tasks: [{ key: "BBP-4", crew: {} }], crewError: null });
  expect(loaded).not.toHaveProperty("loading");
  const active = await capRpc("activeTasks");
  expect(active).toMatchObject({ total: 1, tasks: [{ key: "BBP-4", crew: {} }], crewError: null });
  expect(active).not.toHaveProperty("loading");
}, 15_000);

test("a crew still loading after a minute counts as failed, and the page is told", async () => {
  const { v2, capRpc, dispatch, captainId, invalidations } = await setup();
  await dispatch("BBP-4");
  v2.fail("v2CrewSnapshot", "warming");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    expect(await capRpc()).toMatchObject({ loading: true });
    const before = invalidations().length;
    await vi.advanceTimersByTimeAsync(50_000);
    expect(invalidations().slice(before)).not.toContain("crew:" + captainId);
    await vi.advanceTimersByTimeAsync(14_000);
    const told = () =>
      invalidations()
        .slice(before)
        .filter((tag) => tag === "crew:" + captainId);
    expect(told()).toHaveLength(1);
    const failed = await capRpc();
    expect(failed).toMatchObject({ total: 1, crewError: expect.any(String) });
    expect(failed).not.toHaveProperty("loading");
    const reads = v2.callsOf("v2CrewSnapshot").length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(reads);
    expect(told()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test("Adopt options answer loading for tasks and then for crew, and read no crew before the tasks are in", async () => {
  const { v2, host, captainId, dispatch } = await setup();
  await dispatch("BBP-4");
  host.addThread({ id: "thr_side", status: "idle", title: "Side" });
  const options = () => host.callRpc("adoptOptions", { threadId: "thr_side", open: 1 });
  v2.calls = [];
  v2.fail("v2ListTasks", "warming");
  expect(await options()).toMatchObject({ loading: true, tasksError: null });
  expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(0);
  v2.overrides.delete("v2ListTasks");
  v2.fail("v2CrewSnapshot", "warming");
  expect(await options()).toMatchObject({ loading: true, tasksError: null });
  // Once a list has failed, the crew gets no minute of its own.
  v2.fail("v2ListTasks", "offline");
  const away = await options();
  expect(away).toMatchObject({ tasksError: expect.stringContaining("offline") });
  expect(away).not.toHaveProperty("loading");
  v2.overrides.delete("v2ListTasks");
  v2.fail("v2CrewSnapshot", "offline");
  const failed = await options();
  expect(failed).toMatchObject({ tasksError: expect.stringContaining("offline") });
  expect(failed).not.toHaveProperty("loading");
  v2.overrides.delete("v2CrewSnapshot");
  const settled = await options();
  expect(settled).not.toHaveProperty("loading");
  expect(settled).toMatchObject({ captains: [{ id: captainId, tasks: [{}, {}, {}] }] });
});

test("the Needs you count has the crew's questions while Tasks loads or is away, and keeps its last rows after", async () => {
  const { v2, host, captainId, dispatch } = await setup();
  const thread = await dispatch("BBP-4");
  const count = () => host.callRpc("needsYou", { keys: [captainId] });
  host.updateThread(thread, { status: "idle", hasPendingInteraction: true });
  host.interactions.set(thread, [pendingInteraction(thread, "int_1", "Approve")]);
  // The crew's own questions come from bb, as the banner lists them.
  v2.fail("v2CrewSnapshot", "warming");
  expect(await count()).toEqual({ [captainId]: 1 });
  v2.fail("v2CrewSnapshot", "offline");
  expect(await count()).toEqual({ [captainId]: 1 });
  v2.overrides.delete("v2CrewSnapshot");
  expect(await count()).toEqual({ [captainId]: 1 });
  v2.fail("v2CrewSnapshot", "warming");
  expect(await count()).toEqual({ [captainId]: 1 });
  // bb still says which questions are open.
  host.updateThread(thread, { hasPendingInteraction: false });
  host.interactions.set(thread, []);
  expect(await count()).toEqual({ [captainId]: 0 });
});

test("a team that changes between two pages of its first load is read again, not shown as failed", async () => {
  const { v2, snapshots, scope, watchSnap } = await setup();
  let pages = 0;
  v2.intercept((method, _input, next) => {
    if (method !== "v2ListTasks" || ++pages > 2) return next();
    const { snapshot } = v2.success;
    return pages === 1
      ? { ...(next() as object), nextCursor: "page-x" }
      : { ...v2.pageOf(v2.tasks), snapshot: { ...snapshot, revision: "moved" } };
  });
  await watchSnap(async () => {
    expect((await snapshots.read(scope)).items.length).toBeGreaterThan(0);
    expect(pages).toBe(3);
  });
});

test("asking whether a repo is still loading never fails, so a repo gone since shows its own error", async () => {
  const { v2, tasks } = await setup();
  const [project] = await tasks.listProjects();
  v2.fail("v2ListTasks", "warming");
  const error = await tasks.projectSnapshot(project!.id, ["todo"]).catch((e: unknown) => e);
  expect(tasks.stillLoading(project!.id, error)).toBe(true);
  expect(tasks.stillLoading("removed", error)).toBe(false);
});

test.each(["rate_limited", "offline", "timeout", "unavailable"] as const)(
  "cold %s preserves the fill error until the 30s probe recovers",
  async (code) => {
    const { v2, snapshots, scope, watchSnap } = await setup();
    v2.fail("v2ListTasks", code);
    await watchSnap(async () => {
      const error = await snapshots.read(scope).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TasksError);
      expect(problem(error)).toBe(code);
      expect(error).toMatchObject({ message: `${code} ${code}` });
      v2.overrides.delete("v2ListTasks");
      await vi.advanceTimersByTimeAsync(29999);
      expect(snapshots.active(scope)?.unavailable()).toBe(false);
      await expect(snapshots.read(scope)).rejects.toBe(error);
      expect(v2.callsOf("v2ListTasks")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await snapshots.read(scope)).snapshot.freshness).toBe("current");
      expect(v2.callsOf("v2ListTasks")).toHaveLength(2);
      for (const m of ["v2ListTeams", "v2GetStateMap"]) expect(v2.callsOf(m)).toHaveLength(1);
    }, true);
  },
);

test.each(["unauthorized", "scope_mismatch"] as const)(
  "cold %s pauses the binding",
  async (code) => {
    const { v2, snapshots, scope, watchSnap } = await setup();
    v2.fail("v2ListTasks", code);
    await watchSnap(async () => {
      await vi.advanceTimersByTimeAsync(1);
      expect(snapshots.active(scope)?.unavailable()).toBe(true);
      await expect(snapshots.read(scope)).rejects.toMatchObject({
        message: "Paused: binding unavailable",
        cause: { code },
      });
    }, true);
  },
);

test.each(["offline", "rate_limited", "timeout", "warming", "unavailable"] as const)(
  "one 30s revision probe after %s, then reset and refill",
  async (code) => {
    const { v2, snapshots, scope, watchSnap } = await setup();
    const waits: number[] = [];
    v2.intercept((method, input, next) => {
      if (method !== "v2WatchChanges") return next();
      waits.push((input as { waitMs: number }).waitMs);
      return waits.length === 1 ? refusal(code) : { ...v2.success, kind: "reset" };
    });
    await watchSnap(async () => {
      await vi.advanceTimersByTimeAsync(29999);
      expect(waits).toEqual([7000]);
      expect(snapshots.active(scope)?.peek()?.snapshot.freshness).toBe("stale");
      v2.tasks[0]!.title = "after reset";
      v2.revision++;
      await vi.advanceTimersByTimeAsync(1);
      expect(waits).toEqual([7000, 0]);
      expect(snapshots.active(scope)?.peek()?.items[0]?.title).toBe("after reset");
    }, true);
  },
);

test.each(["unauthorized", "scope_mismatch"] as const)(
  "grant loss %s clears cached issues",
  async (code) => {
    const { v2, snapshots, scope, watchSnap } = await setup();
    v2.fail("v2WatchChanges", code);
    await watchSnap(async () => {
      await vi.waitFor(() => expect(snapshots.active(scope)?.unavailable()).toBe(true));
      expect(snapshots.active(scope)?.peek()).toBeUndefined();
      await expect(snapshots.read(scope)).rejects.toThrow(/unavailable/u);
    });
  },
);

test("renamed issue refreshes by UUID and workflow changes revalidate the map", async () => {
  const { v2, snapshots, scope, watchSnap } = await setup();
  let count = 0;
  v2.overrides.set("v2WatchChanges", () => {
    if (++count > 2) return { ...v2.success, kind: "unchanged" };
    v2.revision++;
    Object.assign(v2.tasks[0]!, { key: "NEW-3", url: "https://linear.app/work/issue/NEW-3" });
    return { ...v2.success, kind: "changed", issueIds: [uuid(3)], workflowChanged: count === 2 };
  });
  await watchSnap(async () => {
    await vi.waitFor(() => expect(v2.callsOf("v2GetStateMap")).toHaveLength(2));
    expect(snapshots.active(scope)?.peek()?.items[0]?.url).toBe(v2.tasks[0]!.url);
  });
});

test("reject unsafe Linear URLs and never fabricate missing native review links", () => {
  const base = { captainId: "thr_c", captainProjectId: null, messageSeq: null, taskKey: "BBP-3" };
  const bad = [
    ..."javascript:alert(1) data:text/plain,hello http://linear.app/a https://linear.app https://linear.app/ https://sub.linear.app/a https://linear.app.evil/a https://u:p@linear.app/a".split(
      " ",
    ),
    "https://linear.app/x y",
    "https://linear.app/a\nb",
    "https://linear.app/" + "x".repeat(2048),
    null,
  ];
  for (const value of bad) {
    expect(linearUrl(value)).toBeNull();
    expect(buildReviewLink({ ...base, taskUrl: value })).toBeNull();
  }
  expect(buildReviewLink({ ...base, taskUrl: task(3).url })).toMatchObject({ href: task(3).url });
});

test("without a Linear attachment the local thread retains its parent, verdict and report times", async () => {
  const { v2, dispatch, ok, store, captainId, host } = await setup();
  const thread = await dispatch("BBP-4");
  const read = () => run(host.server.issues.read([thread], captainId));
  const time = Date.UTC(2031, 0, 1);
  const stamp = (n: number) => new Date(time + n).toISOString();
  Object.assign(
    v2.links.find((row) => row.threadId === thread)!,
    { liveStatus: "unknown", updatedAt: stamp(1) },
  );
  expect((await read())[0]?.updatedAt).toEqual(stamp(1));
  v2.links = [];
  v2.tasks[0]!.updatedAt = stamp(2);
  expect((await read())[0]?.parentTask?.updatedAt).toEqual(stamp(2));
  const since = async (n: number) =>
    JSON.parse((await ok(`status --all --json --since ${encodeCursor(time + n)}`)).stdout).rows;
  expect(await since(1)).toContainEqual(expect.objectContaining({ changedAt: time + 2 }));
  store.putVerdict(
    {
      taskId: uuid(4),
      taskKey: "BBP-4",
      field: "review",
      value: "passed",
      head: null,
      writtenAt: stamp(3),
    },
    time + 3,
  );
  expect(await since(2)).toContainEqual(expect.objectContaining({ changedAt: time + 3 }));
  store.postReport(
    Object.assign(
      { taskId: uuid(4), taskKey: "BBP-4", threadId: thread, commentId: uuid(900) },
      { firstLine: "progress", createdAt: time + 4, wake: null },
    ),
  );
  expect(await since(3)).toContainEqual(expect.objectContaining({ changedAt: time + 4 }));
});

test("confirmed report retries once to its target with the stored text, milestones never wake", async () => {
  const { dispatch, ok, store, host, captainId } = await setup();
  const crew = await dispatch("BBP-3");
  host.sendFails.add(captainId);
  await ok(["milestone", "BBP-3", "--body", "progress"], crew);
  expect(store.owesReports()).toBe(false);
  await ok(["report", "BBP-3", "--body", "Final: sent"], crew);
  const [pending] = store.dueReports(Number.MAX_SAFE_INTEGER, 10);
  expect(pending?.wakeText).toContain("Final: sent");
  host.sendFails.delete(captainId);
  const retry = () =>
    run(retryReports({ bb: host.bb, store, now: () => pending!.nextAttemptAt! + 1 }));
  await Promise.all([retry(), retry()]);
  expect(
    host.sent.filter((m) => m.threadId === captainId && m.text === pending!.wakeText),
  ).toHaveLength(1);
  expect(store.owesReports()).toBe(false);
});

test("issue and reply files reach the seed and task show once each by UUID", async () => {
  const { v2, dispatch, ok, host } = await setup();
  v2.attachments.clear();
  const issue = Buffer.from("task brief\n"),
    reply = Buffer.from([0, 255, 42, 19]);
  const input = join(host.root, "spec.txt");
  writeFileSync(input, issue);
  const files = [v2.add(uuid(3), input, "spec.txt"), v2.add(uuid(7), reply, "proof.png")];
  expect(() => v2.add(uuid(999), input, "missing.txt")).toThrow(/target/u);
  await dispatch("BBP-3");
  expect(v2.callsOf("v2ListAttachments")).toHaveLength(1);
  for (const file of files)
    expect(crewSpawns(host)[0]?.["prompt"]).toContain("attachment get " + file.id);
  v2.calls = [];
  const json = JSON.parse((await ok(`task show --issue ${uuid(3)} --json`)).stdout);
  expect(json.attachments).toMatchObject([files[0]]);
  expect(json.comments[1].attachments).toMatchObject([files[1]]);
  for (const [file, bytes, targetId] of [
    [json.attachments[0], issue, uuid(3)],
    [json.comments[1].attachments[0], reply, uuid(7)],
  ] as const) {
    const out = join(host.root, file.id);
    expect(() => v2.get(file.id, out, uuid(4))).toThrow(/target/u);
    expect(v2.get(file.id, out, targetId)).toEqual({
      taskId: uuid(3),
      commentId: targetId === uuid(3) ? null : targetId,
      sha256: sha256(bytes),
    });
    expect(readFileSync(out)).toEqual(bytes);
  }
  expect(() => v2.get(uuid(999), input)).toThrow(/unknown/u);
  expect(v2.callsOf("v2ListAttachments")).toHaveLength(1);
});

test("a stale partial snapshot displays available facts without dropping local bindings", async () => {
  const { host, v2, dispatch, captainId, snapshots, scope, store } = await setup();
  const thread = await dispatch("BBP-3");
  const before = store.issueThreadsOf([thread]);
  const snapshot = { ...v2.success.snapshot, complete: false, freshness: "stale" };
  v2.overrides.set("v2CrewSnapshot", () => v2.pageOf([], { snapshot, truncated: true }));
  v2.overrides.set("v2ListTasks", () => v2.pageOf([v2.tasks[0]], { snapshot, truncated: true }));
  expect(await snapshots.read(scope)).toMatchObject({
    snapshot,
    truncated: true,
    items: [{ id: uuid(3) }],
  });
  expect(await run(host.server.issues.read([thread], captainId))).toMatchObject([
    { threadId: thread },
  ]);
  expect(store.issueThreadsOf([thread])).toEqual(before);
});

test("two Captains share one poll and ignore an obsolete reply after both stop", async () => {
  const { v2, scope, other, snapshots, pending, first, second, notify, stop } = await openPair();
  try {
    expect(snapshots.active(scope)).toBe(snapshots.active(other));
    expect(v2.callsOf("v2ListTasks")).toHaveLength(1);
    first.abort();
    expect(snapshots.active(other)).toBeDefined();
    second.abort();
    notify.mockClear();
    pending.resolve({ ...v2.success, kind: "reset" });
    await sleep(30);
    expect(notify).not.toHaveBeenCalled();
    expect(snapshots.active(scope)).toBeUndefined();
  } finally {
    stop();
  }
});

test("a cold wrapper generation renegotiates and refills after a feed gap", async () => {
  const { v2, snapshots, scope, watchSnap } = await setup();
  const second = { ...v2.success.snapshot, generation: "two", revision: "rev2" };
  let restarted = false;
  v2.intercept((method, _, next) => {
    if (method === "v2WatchChanges") {
      restarted = true;
      return { ok: true, snapshot: second, kind: "reset" };
    }
    const reply = next();
    return restarted && reply && typeof reply === "object" && "snapshot" in reply
      ? { ...reply, snapshot: second }
      : reply;
  });
  await watchSnap(async () => {
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshots.active(scope)?.peek()?.snapshot.freshness).toBe("stale");
    await vi.advanceTimersByTimeAsync(30000);
    expect(snapshots.active(scope)?.peek()?.snapshot).toMatchObject(second);
    expect(v2.callsOf("version")).toHaveLength(2);
  }, true);
});

test("unchanged ticks on a capped team do not rescan the projection", async () => {
  const { v2, snapshots, scope, watchSnap } = await setup();
  v2.tasks = Array.from({ length: 2001 }, (_, i) => task(i + 3));
  await watchSnap(async () => {
    await vi.advanceTimersByTimeAsync(150);
    expect(snapshots.active(scope)?.peek()?.snapshot.complete).toBe(false);
    expect(v2.callsOf("v2WatchChanges").length).toBeGreaterThan(2);
    expect(v2.callsOf("v2ListTasks")).toHaveLength(4);
  }, true);
});

test("remaining viewer refreshes after first repo removed", async () => {
  const { store, registry, v2, scope, other, snapshots, pending, first, stop } = await openPair();
  try {
    first.abort();
    store.removeRepo(scope.captainId, scope.repo.bbProjectId);
    registry.setRepos(scope.captainId, []);
    v2.tasks[0]!.title = "new title";
    v2.overrides.delete("v2WatchChanges");
    pending.resolve({ ...v2.success, kind: "reset" });
    await vi.waitFor(() =>
      expect(snapshots.active(other)?.peek()?.items[0]?.title).toBe("new title"),
    );
  } finally {
    stop();
  }
});

test("repeated reads share overflow parent", async () => {
  const { v2, host, captainId, dispatch, watchRpc } = await setup();
  const thread = await dispatch("BBP-4");
  v2.links = [];
  v2.tasks[0]!.sortOrder = 99999;
  v2.tasks.push(...Array.from({ length: 2000 }, (_, i) => task(i + 6)));
  v2.hang("v2WatchChanges");
  await watchRpc(async () => {
    v2.calls = [];
    for (let i = 0; i < 3; i++)
      expect((await run(host.server.issues.read([thread], captainId)))[0]?.parentTask).toBeTruthy();
    expect(v2.calls).not.toContain("v2ListTeams");
    expect(v2.calls).not.toContain("v2GetStateMap");
    expect(v2.callsOf("v2GetTask")).toHaveLength(1);
  });
});

test("timeout on one parent should not lose a change", async () => {
  const { v2, ok, fail, dispatch } = await setup();
  await dispatch("BBP-4");
  await dispatch("BBP-5");
  v2.links = [];
  const t = Date.UTC(2031, 0, 1);
  v2.tasks[0]!.updatedAt = new Date(t + 2).toISOString();
  v2.tasks[2]!.parentId = null;
  v2.tasks[2]!.updatedAt = new Date(t + 3).toISOString();
  const restore = v2.intercept((m, input, next) =>
    m === "v2GetTask" && (input as { taskId: string }).taskId === uuid(3)
      ? refusal("timeout")
      : next(),
  );
  const cmd = `status --all --json --since ${encodeCursor(t + 1)}`;
  await fail(cmd);
  restore();
  expect(JSON.parse((await ok(cmd)).stdout).rows).toContainEqual(
    expect.objectContaining({ changedAt: t + 2 }),
  );
});

test.each(["tasks", "crew", "crewRoster"])(
  "%s recovery invalidates when the revision and threads are stable",
  async (method) => {
    const { v2, captainId, invalidations, dispatch, capRpc, watchRpc } = await setup({
      crewPollMs: 25,
      tasksPollMs: 25,
    });
    await dispatch("BBP-4");
    await watchRpc(async () => {
      v2.fail("v2CrewSnapshot", "offline");
      const first = await capRpc(method);
      if (method === "tasks")
        expect(first).toMatchObject({ crewError: expect.stringContaining("offline") });
      const before = invalidations().length;
      v2.overrides.delete("v2CrewSnapshot");
      await vi.waitFor(() => expect(invalidations().slice(before)).toContain("crew:" + captainId));
      const recovered = await capRpc(method);
      if (method === "tasks") expect(recovered).toMatchObject({ crewError: null });
      else {
        if (method === "crewRoster")
          expect(JSON.stringify(recovered)).not.toBe(JSON.stringify(first));
        expect(v2.callsOf("v2CrewSnapshot")).toHaveLength(2);
      }
    }, method);
  },
);

test("binding while watched starts a poll", async () => {
  const { v2, registry, captainId, ok, capRpc, watchRpc } = await setup({
    crewPollMs: 25,
    captainArgs: ["--name", "Test", "--repo", "bb-plugins", "--unbound"],
  });
  await watchRpc(
    async () => {
      await sleep(100);
      await ok(`repo bind proj_plugins --team ${uuid(2)}`);
      await capRpc();
      await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
      registry.setRepos(captainId, []);
      const calls = v2.calls.length;
      await sleep(100);
      expect(v2.calls.slice(calls)).not.toContain("v2WatchChanges");
    },
    "tasks",
    false,
  );
});

test("a delayed detail preserves the transient watch failure that invalidated it", async () => {
  const { snapshots, scope, v2, watchSnap } = await setup();
  const watch = v2.defer("v2WatchChanges");
  const detail = v2.defer("v2GetTask");
  await watchSnap(async () => {
    await vi.advanceTimersByTimeAsync(1);
    const entry = snapshots.active(scope)!;
    const pending = entry.detail(uuid(900));
    await vi.advanceTimersByTimeAsync(1);
    expect(v2.callsOf("v2GetTask")).toHaveLength(1);
    watch.resolve(refusal("offline"));
    await vi.advanceTimersByTimeAsync(1);
    expect(entry.peek()?.snapshot.freshness).toBe("stale");
    detail.resolve(refusal("not_found"));
    await expect(pending).rejects.toMatchObject({ cause: { code: "offline" } });
  }, true);
});

test.each(["reset", "changed"] as const)("delayed %s cannot undo crew grant loss", async (kind) => {
  const { snapshots, scope, v2, watchSnap } = await setup();
  const watch = v2.defer("v2WatchChanges");
  await watchSnap(async () => {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    const fill = v2.defer("v2ListTasks");
    watch.resolve({ ...v2.success, kind, issueIds: [uuid(3)], workflowChanged: false });
    await vi.waitFor(() => expect(v2.callsOf("v2ListTasks")).toHaveLength(2));
    v2.hang("v2WatchChanges");
    const e = snapshots.active(scope)!;
    await expect(
      e.crew(["thr_a"], async () => {
        throw new Error("denied", { cause: { code: "scope_mismatch" } });
      }),
    ).rejects.toThrow();
    expect(e.unavailable()).toBe(true);
    fill.resolve(v2.pageOf(kind === "reset" ? v2.tasks : [v2.tasks[0]]));
    await sleep(100);
    expect(e.peek()).toBeUndefined();
  });
});

test("single team grant loss replaces previously rendered data", async () => {
  const { v2, capRpc, own, watchRpc } = await setup();
  own(uuid(3), "BBP-3");
  const watch = v2.defer("v2WatchChanges");
  await watchRpc(async () => {
    expect(await capRpc()).toMatchObject({ total: 1 });
    watch.resolve(refusal("unauthorized"));
    await sleep(100);
    expect(await capRpc()).toMatchObject({ tasks: [], unavailable: [expect.any(String)] });
  });
});

test.each([
  ["tasks", true],
  ["activeTasks", true],
  ["tasks", false],
  ["activeTasks", false],
] as const)("a denial during the crew join clears %s (watched=%s)", async (method, watched) => {
  const { v2, store, captainId, capRpc, dispatch, own, watchRpc } = await setup();
  await dispatch("BBP-4");
  const check = async () => {
    v2.fail("v2CrewSnapshot", "unauthorized");
    const first = await capRpc(method);
    const next = watched ? await capRpc(method) : first;
    expect(store.ownedTaskIds(captainId).has(uuid(watched ? 3 : 4))).toBe(true);
    const shape = { tasks: [], unavailable: [watched ? expect.any(String) : "proj_plugins"] };
    expect(next).toMatchObject(shape);
    expect(first).toMatchObject(shape);
  };
  if (watched) {
    v2.tasks[0]!.status = "in_progress";
    own(uuid(3), "BBP-3");
    await watchRpc(check, method);
  } else await check();
});

test.each([1, 2])("absent parent with %i bound teams", async (count) => {
  const { v2, ok, fail, dispatch, bindRam, watchRpc } = await setup();
  const thread = await dispatch("BBP-4");
  v2.links = [];
  v2.tasks[1]!.parentId = uuid(900);
  if (count === 2) await bindRam();
  await watchRpc(async () => {
    v2.calls = [];
    for (let i = 0; i < 3; i++) expect((await ok("status --all --json")).stdout).toContain(thread);
    expect(v2.callsOf("v2GetTask")).toHaveLength(count);
  });
  // With no watch, discovery must distinguish confirmed absence from a
  // moved issue or a transient failure before returning a status cursor.
  await ok("status --all --json");
  for (const code of ["wrong_team", "unauthorized", "scope_mismatch", "timeout"] as const) {
    const restore = v2.intercept((method, input, next) => {
      const a = input as { taskId: string; teamId: string };
      return method === "v2GetTask" && a.taskId === uuid(900) && a.teamId === uuid(2)
        ? refusal(code)
        : next();
    });
    await fail("status --all --json");
    restore();
  }
});

test("overflow misses expire on a new revision and transient failures can retry immediately", async () => {
  const { v2, scope, snapshots, watchSnap } = await setup();
  const feed = v2.defer("v2WatchChanges");
  await watchSnap(async () => {
    const entry = snapshots.active(scope)!;
    await entry.read();
    v2.fail("v2GetTask", "offline");
    await expect(entry.detail(uuid(900))).rejects.toThrow(/offline/u);
    v2.overrides.delete("v2GetTask");
    expect(await entry.detail(uuid(900))).toBeNull();
    expect(await entry.detail(uuid(900))).toBeNull();
    v2.revision++;
    v2.tasks.push(task(900));
    v2.overrides.delete("v2WatchChanges");
    feed.resolve({ ...v2.success, kind: "changed", issueIds: [uuid(3)], workflowChanged: false });
    await vi.waitFor(() =>
      expect(entry.peek()?.snapshot.revision).toBe(v2.success.snapshot.revision),
    );
    expect(await entry.detail(uuid(900))).toMatchObject({ id: uuid(900) });
    expect(v2.callsOf("v2GetTask")).toHaveLength(3);
  });
});

test.each([true, false])(
  "one matching overflow parent across two teams watched=%s",
  async (watched) => {
    const { v2, ok, dispatch, bindRam, watchRpc } = await setup();
    const thread = await dispatch("BBP-4");
    v2.links = [];
    v2.tasks[1]!.parentId = uuid(900);
    await bindRam();
    v2.tasks.push(...Array.from({ length: 2000 }, (_, i) => task(i + 1000)), {
      ...task(900),
      sortOrder: 99999,
      updatedAt: "2031-01-01T00:00:00Z",
    });
    const check = async () => {
      const result = await ok("status --all --json");
      expect(result.stdout).toContain(thread);
      expect(result.stdout).toContain("1924992000000");
    };
    if (watched) await watchRpc(check, "tasks", 2);
    else await check();
  },
);

test("unwatched crew scope mismatch hides only the denied team's tasks", async () => {
  const { v2, store, captainId, capRpc, dispatch, own, bindRam } = await setup();
  await dispatch("BBP-4");
  const { teamId, organizationId } = await bindRam();
  v2.tasks.push({ ...task(42), key: "RAM-42", teamId, organizationId });
  own(uuid(42), "RAM-42");
  v2.intercept((method, input, next) =>
    method === "v2CrewSnapshot" && (input as { teamId: string }).teamId === uuid(2)
      ? refusal("scope_mismatch")
      : next(),
  );
  expect(await capRpc()).toMatchObject({
    tasks: [{ key: "RAM-42" }],
    unavailable: ["proj_plugins"],
  });
  expect(store.ownedTaskIds(captainId).has(uuid(4))).toBe(true);
});

test("unwatched issues.read batches missing bindings in chunks of 50 without getTask fan-out and handles warming", async () => {
  const { v2, host, store, captainId } = await setup();
  const threadIds: string[] = [];
  for (let i = 0; i < 60; i++) {
    const n = 200 + i;
    const row = task(n);
    v2.tasks.push(row);
    const threadId = `thr_batch_${i}`;
    threadIds.push(threadId);
    seedIssueThread(store, captainId, {
      threadId,
      taskId: row.id,
      taskKey: row.key,
      presetName: "Implement",
      liveStatus: "idle",
      attachedAt: 1,
      updatedAt: 1,
    });
  }
  v2.links = [];
  v2.calls = [];
  const rows = await run(host.server.issues.read(threadIds, captainId));
  expect(rows).toHaveLength(60);
  expect(v2.callsOf("v2GetTask")).toHaveLength(0);
  expect(v2.callsOf("v2ListTasks")).toHaveLength(2);

  // Warming degrades cleanly without hammering v2GetTask.
  v2.calls = [];
  v2.fail("v2ListTasks", "warming");
  const warmingRows = await run(host.server.issues.read(threadIds, captainId));
  expect(warmingRows).toEqual([]);
  expect(v2.callsOf("v2GetTask")).toHaveLength(0);
});

test("repeated background check passes reuse watchBinding instead of tearing down and revalidating every pass", async () => {
  const { v2, host, dispatch } = await setup();
  const thread = await dispatch("BBP-3");
  host.updateThread(thread, { status: "idle" });
  v2.hang("v2WatchChanges");
  v2.calls = [];

  await host.server.check.pass();
  const teamsAfterFirst = v2.callsOf("v2ListTeams").length;
  const mapsAfterFirst = v2.callsOf("v2GetStateMap").length;
  expect(teamsAfterFirst).toBeLessThanOrEqual(1);
  expect(mapsAfterFirst).toBeLessThanOrEqual(1);

  // Subsequent passes reuse the active watch with zero new validation or team scans.
  await host.server.check.pass();
  await host.server.check.pass();
  expect(v2.callsOf("v2ListTeams")).toHaveLength(teamsAfterFirst);
  expect(v2.callsOf("v2GetStateMap")).toHaveLength(mapsAfterFirst);
  expect(v2.callsOf("v2ListTasks")).toHaveLength(1);
});

test("dispatch listSubtasks accepts stale and warming snapshots cleanly without Incomplete evidence", async () => {
  const { v2, host, dispatch } = await setup();
  const staleSnap = { ...v2.success.snapshot, freshness: "stale" };
  v2.overrides.set("v2ListTasks", () =>
    v2.pageOf([v2.tasks[1], v2.tasks[2]], { snapshot: staleSnap }),
  );
  await dispatch("BBP-3");
  expect(crewSpawns(host)[0]?.["prompt"]).toContain("BBP-4");
  expect(crewSpawns(host)[0]?.["prompt"]).toContain("BBP-5");

  // Warming on subtasks degrades to empty subtasks list instead of failing dispatch.
  v2.fail("v2ListTasks", "warming");
  await dispatch("BBP-4");
  expect(crewSpawns(host)[1]?.["prompt"]).toContain("## Sub-tasks\n\nNone.");
});

test("unwatched reads reload pages but reuse grants and workflow", async () => {
  const { v2, snapshots, scope } = await setup();
  await snapshots.read(scope);
  v2.tasks[0]!.title = "latest";
  expect((await snapshots.read(scope)).items[0]?.title).toBe("latest");
  for (const m of ["v2ListTeams", "v2GetStateMap"]) expect(v2.callsOf(m)).toHaveLength(1);
});

test.each(["rate_limited", "timeout", "offline", "warming", "unauthorized", "wrong_team"] as const)(
  "watch recovery after %s rechecks only invalidated bindings",
  async (code) => {
    const { v2, snapshots, scope, watchSnap } = await setup();
    v2.fail("v2WatchChanges", code);
    await watchSnap(async () => {
      await vi.advanceTimersByTimeAsync(1);
      v2.overrides.set("v2WatchChanges", () => ({ ...v2.success, kind: "unchanged" }));
      await vi.advanceTimersByTimeAsync(30000);
      expect((await snapshots.read(scope)).snapshot.freshness).toBe("current");
      const expected = code === "unauthorized" || code === "wrong_team" ? 2 : 1;
      for (const m of ["v2ListTeams", "v2GetStateMap"])
        expect(v2.callsOf(m)).toHaveLength(expected);
    }, true);
  },
);

test("stale last disconnect drops watched approvals for earlier projects on the team", async () => {
  const { v2, scope, pending, stop, snapshots, watchSnap } = await openPair();
  try {
    pending.resolve(refusal("offline"));
    await vi.waitFor(() =>
      expect(snapshots.active(scope)?.peek()?.snapshot.freshness).toBe("stale"),
    );
  } finally {
    stop();
  }
  v2.projectMaps.set(scope.repo.bbProjectId, { kind: "mapped", teamId: uuid(41) });
  await watchSnap(async () => {
    await expect(snapshots.read(scope)).rejects.toThrow(/projectMap conflict/u);
    expect(v2.callsOf("v2ListTasks")).toHaveLength(1);
    expect(v2.callsOf("v2GetStateMap")).toHaveLength(1);
  });
});

test("a failed cold retry notifies viewers exactly once per failure", async () => {
  const { v2, scope, snapshots } = await setup();
  const notify = vi.fn();
  const stop = new AbortController();
  vi.useFakeTimers();
  try {
    v2.fail("v2ListTasks", "offline");
    snapshots.watch(scope, stop.signal, notify);
    await vi.advanceTimersByTimeAsync(1);
    expect(notify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30000);
    expect(v2.callsOf("v2ListTasks")).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {
    stop.abort();
    vi.useRealTimers();
  }
});

test("captain-3: the banner's tasks load again by themselves, told once, with no other call", async () => {
  const { v2, capRpc, bindRam, own, invalidations, captainId, host } = await setup();
  v2.tasks[0]!.status = "in_progress";
  own(uuid(3), "BBP-3");
  const other = await bindRam();
  await host.reload();
  const { behavior } = host.currentHarness();
  // One repo is in and the other still loads, until `ready`.
  let ready = false;
  let probes = 0;
  const restore = v2.intercept((method, input, next) => {
    const { teamId } = input as { teamId?: string };
    if (method !== "v2ListTasks" || ready || teamId !== other.teamId) return next();
    probes += 1;
    return refusal("warming");
  });
  const stop = behavior.experimental_watchRpc("activeTasks", { input: { captainId } });
  try {
    await vi.waitFor(async () =>
      expect(await capRpc("activeTasks")).toMatchObject({
        loading: true,
        unavailable: [],
        tasks: [{ key: "BBP-3" }],
      }),
    );
    await sleep(100);
    const told = () => invalidations().filter((tag) => tag === "active-tasks:" + captainId).length;
    const before = told();
    v2.calls = [];
    probes = 0;
    // Tasks is asked again, and beside that there is only the watch on the team already in.
    await vi.waitFor(() => expect(probes).toBeGreaterThan(0), { timeout: 10_000 });
    expect(told()).toBe(before);
    expect(v2.calls.filter((method) => method !== "v2WatchChanges")).toEqual([]);
    ready = true;
    await vi.waitFor(() => expect(told()).toBe(before + 1), { timeout: 10_000 });
    expect(await capRpc("activeTasks")).not.toHaveProperty("loading");
  } finally {
    stop();
    restore();
  }
}, 30_000);
