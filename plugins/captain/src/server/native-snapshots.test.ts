import { test, expect, vi } from "vitest";
import { issuesTables } from "./store/issues.ts";
import { encodeCursor } from "./status.ts";
import { retryReports } from "./reports.ts";
import { captainSession, crewSpawns, deferred, newCaptain } from "../../test/test-host.ts";
import { V2Fake, task, refusal, uuid } from "../../test/tasks-v2-fake.ts";
import { bindings } from "./native-bindings.ts";
import { nativeSnapshots } from "./native-snapshots.ts";
import { selectTasksClient } from "./tasks-v2.ts";
import { linearUrl } from "../contract/task-url.ts";
import { buildReviewLink } from "../contract/ship.ts";

async function setup() {
  const v2 = new V2Fake();
  const { host, captainId, as, rpc, dispatch, run } = await captainSession({ tasksMode: "v2", v2 });
  const client = selectTasksClient(host.bb, "v2");
  const { store, registry } = host.server;
  const scope = { captainId, repo: store.captain(captainId)!.repos[0]! };
  const snapshots = nativeSnapshots(
    client,
    bindings(client, store, registry, () => {}),
  );
  v2.calls = [];
  return { v2, host, captainId, scope, snapshots, store, as, rpc, dispatch, run };
}

test("four readers share a single fill and poll; a last release stops the delayed host", async () => {
  const { v2, host, captainId, rpc } = await setup();
  let finish!: (result: unknown) => void;
  const wait = new Promise((resolve) => {
    finish = resolve;
  });
  v2.overrides.set("v2WatchChanges", () => wait);
  const stops = ["tasks", "activeTasks", "crew", "crewRoster"].map((method) =>
    host.harness.behavior.experimental_watchRpc(method, { input: { captainId } }),
  );
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    await Promise.all(["tasks", "activeTasks", "tasks"].map((m) => rpc(m, { captainId })));
    for (const method of ["v2WatchChanges", "v2ListTasks", "v2ListTeams", "v2GetStateMap"])
      expect(v2.calls.filter((c) => c === method)).toHaveLength(1);
  } finally {
    for (const stop of stops) stop();
    finish({ ...v2.success, kind: "unchanged" });
  }
});

test("a capped team keeps owned rows beyond 2000 available by ID, excluding archived and trashed", async () => {
  const { v2, snapshots, scope, store, captainId, as } = await setup();
  v2.tasks = Array.from({ length: 2003 }, (_, i) => ({
    ...task(i + 3),
    sortOrder: i,
    trashed: i === 2001,
    archivedAt: i === 2002 ? "2026-01-01" : null,
  }));
  for (const row of v2.tasks.slice(2000))
    store.recordTaskOwner({
      captainId,
      taskId: row.id,
      taskKey: row.key,
      source: "created",
      at: 0,
    });
  const page = await snapshots.read(scope);
  expect(page.items).toHaveLength(2000);
  expect(page).toMatchObject({ truncated: true, snapshot: { complete: false } });
  const result = await as(["task", "list", "--json"]);
  expect(JSON.parse(result.stdout).tasks).toMatchObject([
    { key: "BBP-2003", url: v2.tasks[2000]!.url },
  ]);
});

test.each(["offline", "rate_limited", "timeout", "warming", "unavailable"] as const)(
  "one 30s revision probe after %s, then reset and refill",
  async (code) => {
    const { v2, snapshots, scope } = await setup();
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      const waits: number[] = [];
      const handle = v2.handle.bind(v2);
      v2.handle = (method, input) => {
        if (method !== "v2WatchChanges") return handle(method, input);
        waits.push((input as { waitMs: number }).waitMs);
        return waits.length === 1 ? refusal(code) : { ...v2.success, kind: "reset" };
      };
      snapshots.watch(scope, controller.signal, () => {});
      await vi.advanceTimersByTimeAsync(29999);
      expect(waits).toEqual([7000]);
      expect(snapshots.active(scope)?.peek()?.snapshot.freshness).toBe("stale");
      v2.tasks[0]!.title = "after reset";
      v2.revision++;
      await vi.advanceTimersByTimeAsync(1);
      expect(waits).toEqual([7000, 0]);
      expect(snapshots.active(scope)?.peek()?.items[0]?.title).toBe("after reset");
    } finally {
      controller.abort();
      vi.useRealTimers();
    }
  },
);
test.each(["unauthorized", "scope_mismatch"] as const)(
  "grant loss %s clears cached issues",
  async (code) => {
    const { v2, snapshots, scope } = await setup();
    const stop = new AbortController();
    try {
      v2.overrides.set("v2WatchChanges", () => refusal(code));
      snapshots.watch(scope, stop.signal, () => {});
      await vi.waitFor(() => expect(snapshots.active(scope)?.unavailable()).toBe(true));
      expect(snapshots.active(scope)?.peek()).toBeUndefined();
      await expect(snapshots.read(scope)).rejects.toThrow(/unavailable/u);
    } finally {
      stop.abort();
    }
  },
);

test("renamed issue refreshes by UUID and workflow changes revalidate the map", async () => {
  const { v2, snapshots, scope } = await setup();
  const stop = new AbortController();
  let count = 0;
  v2.overrides.set("v2WatchChanges", () => {
    count++;
    if (count > 2) return { ...v2.success, kind: "unchanged" };
    v2.revision++;
    Object.assign(v2.tasks[0]!, { key: "NEW-3", url: "https://linear.app/work/issue/NEW-3" });
    return { ...v2.success, kind: "changed", issueIds: [uuid(3)], workflowChanged: count === 2 };
  });
  try {
    snapshots.watch(scope, stop.signal, () => {});
    await vi.waitFor(() => expect(v2.calls.filter((c) => c === "v2GetStateMap")).toHaveLength(2));
    expect(snapshots.active(scope)?.peek()?.items[0]?.url).toBe(v2.tasks[0]!.url);
  } finally {
    stop.abort();
  }
});

test("reject unsafe Linear URLs and never fabricate missing native review links", () => {
  const base = { captainId: "thr_c", captainProjectId: null, messageSeq: null, taskKey: "BBP-3" };
  for (const value of [
    "javascript:alert(1)",
    "data:text/plain,hello",
    "http://linear.app/a",
    "https://linear.app",
    "https://linear.app/",
    "https://sub.linear.app/a",
    "https://linear.app.evil/a",
    "https://u:p@linear.app/a",
    "https://linear.app/x y",
    "https://linear.app/a\nb",
    "https://linear.app/" + "x".repeat(2048),
    null,
  ]) {
    expect(linearUrl(value)).toBeNull();
    expect(buildReviewLink({ ...base, taskUrl: value })).toBeNull();
  }
  expect(buildReviewLink({ ...base, taskUrl: task(3).url })).toMatchObject({ href: task(3).url });
});

test("without a Linear attachment the local thread retains its parent, verdict and report times", async () => {
  const { v2, dispatch, as, store, captainId, host } = await setup();
  const thread = await dispatch("BBP-4");
  const read = () => host.server.issues.read([thread], undefined, undefined, captainId);
  const time = Date.UTC(2031, 0, 1);
  const stamp = (n: number) => new Date(time + n).toISOString();
  const link = v2.links.find((row) => row.threadId === thread)!;
  link.liveStatus = "unknown";
  link.updatedAt = stamp(1);
  expect((await read())[0]?.updatedAt).toEqual(stamp(1));
  v2.links = [];
  v2.tasks[0]!.updatedAt = stamp(2);
  expect((await read())[0]?.parentTask?.updatedAt).toEqual(stamp(2));
  const since = async (n: number) =>
    JSON.parse((await as(["status", "--all", "--json", "--since", encodeCursor(time + n)])).stdout)
      .rows;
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
  store.postReport({
    taskId: uuid(4),
    taskKey: "BBP-4",
    threadId: thread,
    commentId: uuid(900),
    firstLine: "progress",
    createdAt: time + 4,
    wake: null,
  });
  expect(await since(3)).toContainEqual(expect.objectContaining({ changedAt: time + 4 }));
});
test("confirmed report retries once to its target with the stored text, milestones never wake", async () => {
  const { dispatch, run, store, host, captainId } = await setup();
  const crew = await dispatch("BBP-3");
  host.sendFails.add(captainId);
  expect((await run(["milestone", "BBP-3", "--body", "progress"], crew)).exitCode).toBe(0);
  expect(store.owesReports()).toBe(false);
  expect((await run(["report", "BBP-3", "--body", "Final: sent"], crew)).exitCode).toBe(0);
  const [pending] = store.dueReports(Number.MAX_SAFE_INTEGER, 10);
  expect(pending?.wakeText).toContain("Final: sent");
  host.sendFails.delete(captainId);
  const retry = () => retryReports({ bb: host.bb, store, now: () => pending!.nextAttemptAt! + 1 });
  await Promise.all([retry(), retry()]);
  expect(
    host.sent.filter((m) => m.threadId === captainId && m.text === pending!.wakeText),
  ).toHaveLength(1);
  expect(store.owesReports()).toBe(false);
});
test("issue and reply files reach the seed and task show once each by UUID", async () => {
  const { v2, dispatch, as, host } = await setup();
  const files = [
    { id: uuid(700), fileName: "spec.txt", commentId: null },
    { id: uuid(701), fileName: "proof.png", commentId: uuid(7) },
  ];
  v2.attachments.set(uuid(3), files);
  await dispatch("BBP-3");
  expect(v2.calls.filter((c) => c === "v2ListAttachments")).toHaveLength(1);
  for (const file of files)
    expect(crewSpawns(host)[0]?.["prompt"]).toContain("attachment get " + file.id);
  v2.calls = [];
  const json = JSON.parse((await as(["task", "show", "--issue", uuid(3), "--json"])).stdout);
  expect(json.attachments).toMatchObject([files[0]]);
  expect(json.comments[1].attachments).toMatchObject([files[1]]);
  expect(v2.calls.filter((c) => c === "v2ListAttachments")).toHaveLength(1);
});
test("legacy delivery must drain before native mode; no legacy carry after drain", async () => {
  const { host } = await captainSession();
  const db = host.bb.storage.database();
  db.prepare(
    "INSERT INTO crew_reports(thread_id,task_id,task_key,comment_id,notify,created_at,delivery_state) VALUES('thr_old','old','OLD-1','comment',1,1,'pending')",
  ).run();
  expect(() => issuesTables(db, true)).toThrow(/Drain pending/u);
  db.prepare("UPDATE crew_reports SET delivery_state='delivered' WHERE comment_id='comment'").run();
  expect(() => issuesTables(db, true)).not.toThrow();
  const session = await setup();
  await session.host.server.issues.carryCrew(["thr_old"], session.captainId);
  expect(session.v2.calls).toEqual([]);
});
test("a stale partial snapshot displays available facts without dropping local bindings", async () => {
  const { host, v2, dispatch, captainId, snapshots, scope } = await setup();
  const thread = await dispatch("BBP-3");
  const before = host.server.store.issueThreadsOf([thread]);
  const snapshot = { ...v2.success.snapshot, complete: false, freshness: "stale" };
  v2.overrides.set("v2CrewSnapshot", () => ({
    ok: true,
    snapshot,
    items: [],
    truncated: true,
    nextCursor: null,
  }));
  v2.overrides.set("v2ListTasks", () => ({
    ok: true,
    snapshot,
    items: [v2.tasks[0]],
    truncated: true,
    nextCursor: null,
  }));
  expect(await snapshots.read(scope)).toMatchObject({
    snapshot,
    truncated: true,
    items: [{ id: uuid(3) }],
  });
  expect(await host.server.issues.read([thread], undefined, undefined, captainId)).toMatchObject([
    { threadId: thread },
  ]);
  expect(host.server.store.issueThreadsOf([thread])).toEqual(before);
});

test("two Captains share one poll and ignore an obsolete reply after both stop", async () => {
  const { host, v2, scope, snapshots } = await setup();
  const captainId = await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
  const other = { captainId, repo: host.server.store.captain(captainId)!.repos[0]! };
  v2.calls = [];
  const pending = deferred<unknown>();
  v2.overrides.set("v2WatchChanges", () => pending.promise);
  const first = new AbortController(),
    second = new AbortController();
  const notify = vi.fn();
  snapshots.watch(scope, first.signal, notify);
  snapshots.watch(other, second.signal, notify);
  try {
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    expect(snapshots.active(scope)).toBe(snapshots.active(other));
    expect(v2.calls.filter((c) => c === "v2ListTasks")).toHaveLength(1);
    first.abort();
    expect(snapshots.active(other)).toBeDefined();
    second.abort();
    notify.mockClear();
    pending.resolve({ ...v2.success, kind: "reset" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(notify).not.toHaveBeenCalled();
    expect(snapshots.active(scope)).toBeUndefined();
  } finally {
    first.abort();
    second.abort();
  }
});

test("a cold wrapper generation renegotiates and refills after a feed gap", async () => {
  const { v2, snapshots, scope } = await setup();
  const controller = new AbortController();
  const second = { ...v2.success.snapshot, generation: "two", revision: "rev2" };
  const original = v2.handle.bind(v2);
  let restarted = false;
  v2.handle = (method, input) => {
    if (method === "v2WatchChanges") {
      restarted = true;
      return { ok: true, snapshot: second, kind: "reset" };
    }
    const reply = original(method, input);
    if (restarted && reply && typeof reply === "object" && "snapshot" in reply)
      return { ...reply, snapshot: second };
    return reply;
  };
  vi.useFakeTimers();
  try {
    snapshots.watch(scope, controller.signal, () => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshots.active(scope)?.peek()?.snapshot.freshness).toBe("stale");
    await vi.advanceTimersByTimeAsync(30000);
    expect(snapshots.active(scope)?.peek()?.snapshot).toMatchObject(second);
    expect(v2.calls.filter((c) => c === "version")).toHaveLength(2);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});
