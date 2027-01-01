import { cloudProvider } from "../src/server/cloud/provider.ts";
import type { CloudHost } from "../src/server/cloud/types.ts";
import { cloudContract } from "../src/server/rpc/cloud.ts";
import { openTargetStore } from "../src/server/lib/targets.ts";
import { expect, test } from "vite-plus/test";
import { compatFixture } from "./compat-fixture.ts";
import { turn } from "./cloud-fixture.ts";
import { chat, created, eventually, text, who } from "./devin-service.ts";
import { identity } from "../src/server/cloud/store.ts";

test.each([true, false])(
  "links both sides of the spawn race, archives old history and never prompts or wakes Devin (late %s)",
  async (late) => {
    const f = await compatFixture({ late, projectId: "proj_cloud" });
    const service = f.service;
    const old = service.add("sleeping", { archived: true, lifecycle: "suspended" });
    const active = service.add("complete", { lifecycle: "suspended" });
    service.add("unrelated", { creator: "teammate" });
    const status = await f.restart();
    expect(status).toMatchObject({
      online: true,
      mode: "compat",
      projectId: "proj_cloud",
      partial: false,
    });
    expect(f.rows.size).toBe(2);
    const archived = f.get(f.store.get(old.id)!.threadId);
    expect(archived.thread.archivedAt).not.toBeNull();
    expect(archived.thread.projectId).toBe("proj_cloud");
    const row = f.get(f.store.get(active.id)!.threadId);
    expect(row.thread.archivedAt).toBeNull();
    expect(row.read).toBe(true);
    expect(row.input).toEqual([expect.objectContaining({ visibility: "agent-only" })]);
    for (const local of f.rows.values()) {
      expect(local.deltas.filter((d) => d.kind === "input.accepted")).toHaveLength(1);
      expect(local.deltas.filter((d) => d.kind === "input.provider")).toHaveLength(1);
      expect(local.deltas.filter((d) => d.kind === "item.textClose")).toHaveLength(1);
    }
    const before = structuredClone(row.deltas);
    await f.sync();
    await f.restart();
    expect(row.deltas).toEqual(before);
    service.history.get(active.id)!.push(chat("later", "devin", "A later reply", created + 20000));
    service.change(active.id, { updatedAt: created + 20000 });
    await f.sync();
    expect(row.deltas.filter((d) => d.kind === "item.textClose")).toHaveLength(2);
    expect(f.rows.size).toBe(2);
    expect(service.count("session/resume")).toBe(0);
    expect(service.count("session/new")).toBe(0);
    expect(service.count("session/prompt")).toBe(0);
    expect(service.writes).toEqual([]);
  },
);

test("the hidden link is read even if Devin has no history to replay", async () => {
  const f = await compatFixture();
  const job = f.service.add("empty", { lifecycle: "suspended" });
  f.service.history.set(job.id, []);
  await f.restart();
  const thread = f.get(f.store.get(job.id)!.threadId);
  expect(thread.read).toBe(true);
  expect(thread.deltas).toHaveLength(3);
  expect(f.service.count("session/prompt")).toBe(0);
});

test("a teammate handoff is retained locally, then restored and deleted on loss of access with no remote writes", async () => {
  const f = await compatFixture();
  const job = f.service.add("assigned", { creator: "teammate", assignees: [who.user] });
  await f.restart();
  const ref = identity(f.store.get(job.id)!);
  const { thread } = f.get(ref.threadId);
  f.service.change(job.id, { assignees: [] });
  await f.sync();
  expect(thread.archivedAt).not.toBeNull();
  expect(f.store.get(job.id)?.access).toBe("assigned-away");
  await f.archive(thread.id, false);
  expect(thread.archivedAt).not.toBeNull();
  expect((await f.dispatch(thread, turn(ref).input)).action).toBe("reject");
  f.service.change(job.id, { assignees: [who.user] });
  await f.sync();
  expect(thread.archivedAt).toBeNull();
  expect(f.rows.size).toBe(1);
  f.service.change(job.id, { assignees: [] });
  f.service.errors.set("GET /v3/organizations/org-test/sessions/" + job.id, 403);
  await f.sync();
  expect(f.rows.size).toBe(0);
  expect(f.store.get(job.id)).toBeUndefined();
  expect(f.service.writes).toEqual([]);
  expect(f.service.count("session/cancel")).toBe(0);
});

test("a settings refresh cannot silently expand a session-limited connection", async () => {
  const f = await compatFixture();
  const job = f.service.add("allowed");
  f.service.add("private");
  await f.harness.behavior.setSettings({ cloudSessionIds: job.id });
  await f.restart();
  expect(f.rows.size).toBe(1);
  await f.harness.behavior.setSettings({ cloudSessionIds: "" });
  expect(await f.restart()).toMatchObject({ online: false });
  expect(f.rows.size).toBe(1);
  await f.harness.behavior.setSettings({ cloudSessionIds: job.id });
  expect(await f.restart()).toMatchObject({ online: true });
  expect(f.rows.size).toBe(1);
});
test("Settle, either form of Undo, remote archive and reactivation do not echo or cancel a run", async () => {
  const f = await compatFixture();
  const job = f.service.add("job", { state: "working" });
  await f.restart();
  const ref = identity(f.store.get(job.id)!);
  const { thread } = f.get(ref.threadId);
  await f.archive(thread.id, true);
  const [op] = f.store.archives();
  expect(op).toMatchObject({ root: job.id, phase: "waiting" });
  expect(op!.deadline).toBeGreaterThan(Date.now() + 9000);
  await f.bridge.threadStop({ ...ref, activeTurnId: null, intent: "interrupt" });
  await f.harness.callRpc("resolveArchive", { operationId: op!.id, action: "undo" });
  expect(thread.archivedAt).toBeNull();
  expect(f.store.archives()).toEqual([]);
  await f.archive(thread.id, true);
  await f.archive(thread.id, false);
  expect(f.store.archives()).toEqual([]);
  f.service.archive(job.id);
  await f.sync();
  expect(thread.archivedAt).not.toBeNull();
  f.service.archive(job.id, false);
  await f.sync();
  expect(thread.archivedAt).toBeNull();
  expect(f.service.count("session/cancel")).toBe(0);
  expect(f.service.writes).toEqual([]);
  await f.archive(thread.id, true);
  f.store.storeArchive({ ...f.store.archives()[0]!, deadline: Date.now() - 1 });
  await f.restart();
  await eventually(() => f.service.writes.length === 1 && f.store.archives().length === 0);
  await f.archive(thread.id, false);
  expect(f.service.writes).toEqual([
    "POST /v3/organizations/org-test/sessions/devin-job/archive",
    "POST /v3/organizations/org-test/sessions/devin-job/unarchive",
  ]);
});
test("direct Cloud starts use the original project, lock uncertain deliveries, and do not create replacements on clear", async () => {
  const f = await compatFixture();
  await f.restart();
  const thread = f.add("rampage", [{ ...text("do the work"), mentions: [] }]);
  const ref = await f.open(thread.id);
  expect(f.service.count("session/new")).toBe(1);
  expect(f.service.count("session/prompt")).toBe(1);
  expect(
    f.service.methods.find((m) => m.method === "session/set_config_option")?.params.value,
  ).toBe("owner/repo");
  await f.sync();
  expect(f.rows.size).toBe(1);
  expect(f.get(ref.threadId).thread.projectId).toBe("rampage");
  await expect(f.open(thread.id)).rejects.toThrow(/new thread/);
  expect(f.service.count("session/new")).toBe(1);
  f.store.begin(thread.id, "unconfirmed");
  expect((await f.dispatch(thread, turn(ref).input)).action).toBe("reject");
  await expect(f.bridge.turnStart(turn(ref))).rejects.toThrow(/previous delivery/);
  expect(f.service.count("session/prompt")).toBe(1);
});
test("only BB can attest its owner and other accounts cannot read or mutate Cloud sessions", async () => {
  const f = await compatFixture();
  await expect(f.harness.callRpc("cloudOwner", null)).rejects.toThrow(/one owner/);
  await expect(
    f.harness.callRpc("cloudOwner", null, {
      experimental_caller: { kind: "plugin", pluginId: "another" },
    }),
  ).rejects.toThrow(/one owner/);
  await f.restart();
  const caller = { experimental_user: { id: "unexpected" } };
  await expect(f.harness.callRpc("cloudStatus", null, caller)).rejects.toThrow(/one owner/);
  await expect(f.harness.callRpc("refreshCloud", null, caller)).rejects.toThrow(/one owner/);
  await f.bridge.dispose?.();
  await expect(f.harness.callRpc("refreshCloud", null)).rejects.toThrow(/unavailable/);
});

test("missing owner verification never enables the network or creates a BB thread", async () => {
  const f = await compatFixture({ version: "0.10.0" });
  f.service.add("blocked");
  await expect(f.restart()).rejects.toThrow(/unavailable|personal BB/);
  expect(f.rows.size).toBe(0);
  expect(f.service.requests).toEqual([]);
  expect(f.service.methods).toEqual([]);
});

test("disconnect keeps existing bindings pinned until the last thread is deleted", async () => {
  const f = await compatFixture({ projectId: "proj_cloud" });
  const first = f.service.add("one");
  const second = f.service.add("two");
  await f.restart();
  const one = f.store.get(first.id)!.threadId;
  const two = f.store.get(second.id)!.threadId;
  await f.harness.behavior.setSettings({ cloudToken: "" });
  await f.restart();
  f.forget(one);
  expect(f.store.connection()?.project).toBe("proj_cloud");
  expect(f.store.get(second.id)?.threadId).toBe(two);
  expect(() => f.store.connect({ ...who, user: "other" }, () => "id")).toThrow(/different/);
  f.forget(two);
  expect(f.store.connection()).toBeNull();
  expect(await f.harness.callRpc("cloudStatus", null)).toMatchObject({
    configured: false,
    mode: "cli",
  });
  expect(f.service.writes).toEqual([]);
});

test("adding another BB account stops sync and closes access to the cached connection", async () => {
  const f = await compatFixture({ version: "0.53.0" });
  let several = false;
  const { threads, projects } = f.bb.sdk;
  Object.defineProperty(f.bb, "sdk", {
    value: {
      projects,
      threads,
      experimental_people: {
        async me() {
          return { several, person: { id: "usr_fake_owner", isOwner: true, removedAt: null } };
        },
      },
    },
  });
  const job = f.service.add("personal");
  expect(await f.restart()).toMatchObject({ online: true });
  const id = f.store.get(job.id)!.threadId;
  const requests = f.service.methods.length;
  several = true;
  f.service.add("another");
  expect(await f.sync()).toMatchObject({
    online: false,
    issue: expect.stringContaining("one owner"),
  });
  await expect(f.harness.callRpc("synchronized", { threadId: id })).rejects.toThrow(/one owner/);
  expect(f.rows.size).toBe(1);
  expect(f.service.methods.length).toBe(requests);
});

test("one session keeps its original BB id and project on upgrade, new sessions bind natively", async () => {
  const f = await compatFixture({ projectId: "proj_cloud" });
  const first = f.service.add("first");
  await f.restart();
  const old = f.get(f.store.get(first.id)!.threadId);
  const size = old.deltas.length;
  await f.bridge.dispose?.();
  const upgraded = await f.harness.lifecycle.reload(async (bb) => {
    Object.defineProperty(bb.providers, "experimental_supportsExternalSessions", { value: true });
    openTargetStore(bb);
    const cloud = await cloudProvider(bb, (_, signal) => f.service.network(signal));
    cloud.register();
    bb.rpc.register(cloudContract, cloud.rpc);
  });
  const bound: string[] = [];
  const replayed: string[] = [];
  const populated: CloudHost = {
    ...f.host,
    externalSessions: {
      assertOwner() {},
      project() {
        throw new Error("Do not recreate a pinned project");
      },
      bind({ projectId, providerThreadId }) {
        bound.push(projectId + " " + providerThreadId);
        return "native-thread";
      },
      reflect() {},
      revoke() {},
      replay({ threadId, entries }) {
        replayed.push(threadId);
        return entries.length;
      },
    },
  };
  const second = f.service.add("second");
  const create =
    upgraded.harness.inspection.registrations.providerRegistrations[0]!.experimental_serverBridge!;
  const bridge = create(populated);
  try {
    await bridge.recoverThreads!({ threads: [] });
    const status = await upgraded.harness.callRpc("refreshCloud", null);
    expect(status).toMatchObject({ mode: "native", projectId: "proj_cloud", partial: false });
    expect(bound).toEqual(["proj_cloud " + second.id]);
    expect(replayed).toEqual(["native-thread"]);
    expect(old.deltas).toHaveLength(size);
    expect(f.rows.size).toBe(1);
    f.service.history
      .get(first.id)!
      .push(chat("post-upgrade", "devin", "Still the original thread", created + 20000));
    f.service.change(first.id, { updatedAt: created + 20000 });
    await upgraded.harness.callRpc("refreshCloud", null);
    expect(old.deltas.filter((x) => x.kind === "item.textClose")).toHaveLength(2);
    expect(bound).toHaveLength(1);
    expect(f.service.count("session/new")).toBe(0);
    expect(f.service.count("session/prompt")).toBe(0);
  } finally {
    await bridge.dispose?.();
    await upgraded.harness.lifecycle.dispose();
  }
});

test("a cold, paginated inbox keeps finished jobs in Next Action and archived history out, including after sync", async () => {
  const f = await compatFixture({ late: true });
  f.service.pageSize = 6;
  for (let i = 0; i < 39; i++)
    f.service.add(String(i), {
      state: i < 3 ? "blocked" : "finished",
      archived: i >= 14,
      archivedAt: i >= 14 ? created + 5000 : null,
      lifecycle: i < 3 ? "running" : "suspended",
      repos: i % 2 === 0 ? ["team/repo", "team/docs"] : [],
    });
  f.service.add("elsewhere", { creator: "other" });
  const status = await f.restart();
  expect(status).toMatchObject({ projectId: "proj_personal", partial: false });
  expect(f.rows.size).toBe(39);
  const visible = () => [...f.rows.values()].filter(({ thread }) => thread.archivedAt === null);
  expect(visible()).toHaveLength(14);
  await f.restart();
  f.service.add("overnight", {
    state: "finished",
    creator: "other",
    automation: "mine",
    createdAt: Date.now() + 1000,
    updatedAt: Date.now() + 2000,
  });
  await f.sync();
  expect(f.rows.size).toBe(40);
  expect(visible()).toHaveLength(15);
  expect(f.service.count("session/new")).toBe(0);
  expect(f.service.count("session/prompt")).toBe(0);
  expect(f.service.writes).toHaveLength(0);
});

test("a denied remote reopen rolls back locally and leaves the same history and a visible error", async () => {
  const f = await compatFixture();
  const job = f.service.add("closed", { archived: true, lifecycle: "suspended" });
  await f.restart();
  const row = f.store.get(job.id)!;
  f.service.errors.set("POST /v3/organizations/org-test/sessions/" + job.id + "/unarchive", 403);
  await f.archive(row.threadId, false);
  expect(f.get(row.threadId).thread.archivedAt).not.toBeNull();
  expect(f.service.writes).toHaveLength(1);
  expect(f.store.archives()).toHaveLength(0);
  expect(await f.harness.callRpc("synchronized", { threadId: row.threadId })).toMatchObject({
    archived: true,
    issue: expect.stringContaining("denied"),
  });
});

test("a dispatch for a different provider is unaffected and a forged link cannot start remote work", async () => {
  const f = await compatFixture();
  await f.restart();
  const input = turn({ threadId: "t", providerThreadId: "p" }).input;
  const thread = f.add("p", input, { devinBindTicket: "bogus" }, "devin");
  await expect(f.open(thread.id)).rejects.toThrow(/context|missing/);
  expect(f.service.count("session/new")).toBe(0);
  expect(f.service.count("session/prompt")).toBe(0);
  expect(await f.dispatch({ ...thread, providerId: "devin", archivedAt: 123 }, [])).toEqual({
    action: "proceed",
  });
});

test("interactive sessions suppress echoes between live events and delayed history reads", async () => {
  const f = await compatFixture();
  const { id } = f.service.add("active", { state: "working" });
  await f.restart();
  const row = f.get(f.store.get(id)!.threadId);
  f.service.update(id, "user_message_chunk", { messageId: "u-later", content: text("in Devin") });
  f.service.update(id, "agent_message_chunk", {
    messageId: "a-later",
    content: text("new agent reply"),
  });
  f.service.update(id, "state_update", { state: "idle", stopReason: "end_turn" });
  await eventually(() =>
    row.deltas.some((d) => d.kind === "item.textClose" && d.text === "new agent reply"),
  );
  f.service.change(id, { state: "finished", lastTurn: "newer" });
  f.service.history
    .get(id)!
    .push(chat("u-later", "user", "in Devin"), chat("a-later", "devin", "new agent reply"));
  await f.restart();
  expect(
    row.deltas.filter((d) => d.kind === "input.provider" && d.text.includes("in Devin")),
  ).toHaveLength(1);
  expect(
    row.deltas.filter((d) => d.kind === "item.textClose" && d.text === "new agent reply"),
  ).toHaveLength(1);
});

test.each(["spawn", "history"] as const)(
  "recovers a lost %s response after reload without repeating work",
  async (lose) => {
    const f = await compatFixture({ lose });
    const job = f.service.add("lost", { lifecycle: "suspended" });
    expect(await f.restart()).toMatchObject({ partial: true });
    expect(f.rows.size).toBe(1);
    const [first] = [...f.rows.keys()];
    expect(await f.restart()).toMatchObject({ partial: false });
    expect(f.rows.size).toBe(1);
    expect(f.store.get(job.id)?.threadId).toBe(first);
    const row = f.get(first!);
    expect(row.deltas.filter((d) => d.kind === "input.accepted")).toHaveLength(1);
    expect(row.deltas.filter((d) => d.kind === "item.textClose")).toHaveLength(1);
    expect(f.service.count("session/prompt")).toBe(0);
    expect(f.service.count("session/new")).toBe(0);
  },
);

test("a stale delayed BB archive event cannot override an Undo", async () => {
  const f = await compatFixture();
  const job = f.service.add("late");
  await f.restart();
  const id = f.store.get(job.id)!.threadId;
  await f.archive(id, true);
  const delayed = { ...f.get(id).thread };
  await f.archive(id, false);
  const result = await f.harness.behavior.emitThreadEvent("thread.archived", { thread: delayed });
  expect(result.errors).toEqual([]);
  expect(f.store.archives()).toHaveLength(0);
  expect(f.get(id).thread.archivedAt).toBeNull();
  expect(f.service.writes).toHaveLength(0);
});

test("reconnect repairs missed BB archive events without acting on stale local state in Devin", async () => {
  const f = await compatFixture();
  const open = f.service.add("open");
  const closed = f.service.add("asleep", { archived: true, lifecycle: "suspended" });
  const assigned = f.service.add("assigned", { creator: "other", assignees: [who.user] });
  await f.restart();
  f.service.change(assigned.id, { assignees: [] });
  await f.sync();
  const thread = (id: string) => f.get(f.store.get(id)!.threadId).thread;
  await f.bridge.dispose?.();
  thread(open.id).archivedAt = Date.now();
  thread(closed.id).archivedAt = null;
  thread(assigned.id).archivedAt = null;
  await f.restart();
  expect(thread(open.id).archivedAt).toBeNull();
  expect(thread(closed.id).archivedAt).not.toBeNull();
  expect(thread(assigned.id).archivedAt).not.toBeNull();
  expect(f.store.archives()).toHaveLength(0);
  expect(f.service.writes).toEqual([]);
});

test("a large transcript is confirmed in ordered pages before initial read and skipped after reload", async () => {
  const f = await compatFixture();
  const job = f.service.add("pages", { lifecycle: "suspended" });
  f.service.pageSize = 200;
  f.service.history.set(
    job.id,
    Array.from({ length: 423 }, (_, i) => chat("item-" + i, "devin", "reply-" + i, created + i)),
  );
  expect(await f.restart()).toMatchObject({ partial: false });
  const row = f.get(f.store.get(job.id)!.threadId);
  expect(row.read).toBe(true);
  expect(row.deltas.filter((d) => d.kind === "turn.open")).toHaveLength(4);
  const replies = row.deltas.filter((d) => d.kind === "item.textClose");
  expect(replies).toHaveLength(423);
  expect(replies.map((r) => r.text)).toEqual(Array.from({ length: 423 }, (_, i) => "reply-" + i));
  await f.restart();
  expect(row.deltas.filter((d) => d.kind === "item.textClose")).toHaveLength(423);
});
