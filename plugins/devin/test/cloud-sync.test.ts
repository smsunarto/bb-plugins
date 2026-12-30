import { beforeEach, afterEach, test, expect } from "vite-plus/test";
import { fixture, type Fixture, turn } from "./cloud-fixture.ts";
import { chat, created, who, text, eventually } from "./devin-service.ts";
import { repoForGitRemote } from "../src/server/cloud/metadata.ts";

let f: Fixture;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  await f.close();
});

test("a paged cold sync keeps all 14 active jobs out of archive, indexes 25 sleeping histories quietly and skips unrelated work", async () => {
  const { service, sync, project, rows } = f;
  service.pageSize = 7;
  for (let n = 0; n < 39; n++) {
    const archived = n >= 14;
    service.add(String(n), {
      archived,
      archivedAt: archived ? created + 8000 : null,
      lifecycle: n < 3 ? "running" : "suspended",
      state: n < 3 ? "blocked" : "finished",
      repos: n % 3 === 0 ? [] : n % 3 === 1 ? ["owner/repo"] : ["owner/repo", "other/project"],
    });
  }
  service.add("different", { creator: "teammate", repos: ["owner/repo"] });
  service.add("bot", { creator: null, automation: "theirs", isAutomation: true });
  await sync.start();
  expect(sync.summary()).toMatchObject({ online: true, partial: false });
  expect(rows.size).toBe(39);
  expect([...rows.values()].filter((r) => r.archived)).toHaveLength(25);
  expect(
    [...rows.values()].every(
      (r) => r.projectId === project.id && r.history.size === 2 && r.events.length === 0,
    ),
  ).toBe(true);
  expect(service.count("session/resume")).toBe(3);
  expect(service.count("session/new")).toBe(0);
  expect(service.count("session/prompt")).toBe(0);
  expect(service.writes).toEqual([]);
  expect(sync.view(f.ref("devin-24").threadId)?.prs).toEqual(["https://example.com/pull/1"]);
  f.current("devin-3").title = "My local title";
  service.change("devin-3", { title: "Remote edit" });
  await f.restart();
  expect(f.current("devin-3").title).toBe("My local title");
  expect(rows.size).toBe(39);
  expect([...rows.values()].every((r) => r.history.size === 2 && r.events.length === 0)).toBe(true);
  expect(project.created).toBe(1);
});

test("assignment is independent of creator and automation ownership, reassignment pauses live work until eligibility returns", async () => {
  const { service, sync, store } = f;
  const job = service.add("assigned", {
    creator: "other",
    assignees: [who.user],
    state: "working",
  });
  service.add("owned-bot", { creator: "other", automation: "mine" });
  service.add("other-bot", { creator: "other", automation: "theirs" });
  service.add("creator", { creator: who.user, assignees: ["other"] });
  await sync.start();
  expect(f.rows.size).toBe(3);
  const ref = f.ref(job.id);
  const action = await sync.archives.settle(ref);
  service.ask(job.id, 1);
  await eventually(() => f.questions.length > 0);
  service.change(job.id, { assignees: [] });
  service.history.get(job.id)?.push(chat("new", "user", "post-transfer", created + 13000));
  const original = f.current(job.id);
  const priorCount = original.history.size;
  await sync.sync(true);
  expect(original.archived).toBe(true);
  expect(original.history.size).toBe(priorCount);
  expect(store.archives()).toEqual([]);
  expect(f.questions[0]?.signal?.aborted).toBe(true);
  expect(sync.view(ref.threadId)?.access).toBe("assigned-away");
  expect(() => sync.archives.reopen(ref)).toThrow(/reassigned/i);
  expect(() => sync.archives.undo(action.operationId)).toThrow();
  await expect(sync.send(turn(ref))).rejects.toThrow();
  expect(service.writes).toEqual([]);
  expect(service.count("session/cancel")).toBe(0);
  expect(service.responses).toEqual([]);
  service.change(job.id, { assignees: [who.user], state: "finished", lastTurn: "newer" });
  await sync.sync(true);
  expect(f.ref(job.id)).toEqual(ref);
  expect(original.archived).toBe(false);
  expect(original.history.get("user:new")).toMatchObject({ text: "post-transfer" });
  expect(sync.view(ref.threadId)?.access).toBe("eligible");
  expect(f.questions).toHaveLength(1);
});

test("suspended sessions remain passive, a later outcome signals once, and a stale update cannot undo archive or assignment", async () => {
  const { service, sync } = f;
  const job = service.add("old", { lifecycle: "suspended" });
  await sync.start();
  const ref = f.ref(job.id),
    row = f.current(job.id);
  const earlier = job.updatedAt;
  service.change(job.id, { lastTurn: "overnight" });
  await sync.sync(true);
  await sync.sync(true);
  expect(row.events.filter((e) => e.kind === "turn.boundary")).toHaveLength(1);
  expect(row.archived).toBe(false);
  service.archive(job.id);
  await sync.sync(true);
  expect(row.archived).toBe(true);
  const archivedAt = job.updatedAt;
  service.change(job.id, { archived: false, updatedAt: earlier });
  await sync.sync(true);
  expect(row.archived).toBe(true);
  service.change(job.id, { archived: true, updatedAt: archivedAt + 1000, title: "edited title" });
  await sync.sync(true);
  expect(row.archived).toBe(true);
  service.change(job.id, { lastTurn: "resumed" });
  await sync.sync(true);
  expect(row.archived).toBe(false);
  expect(f.ref(job.id)).toEqual(ref);
  expect(service.count("session/resume")).toBe(0);
  expect(service.writes).toEqual([]);
});

test("an incomplete scan and a missing import project never delete or duplicate threads", async () => {
  const { service, sync, store } = f;
  const job = service.add("first");
  await sync.start();
  const ref = f.ref(job.id);
  const checkpoint = store.connection()?.through_ms;
  service.pageSize = 1;
  service.add("second");
  service.repeatPage = true;
  await sync.sync(true);
  expect(sync.connected).toBe(false);
  expect(store.connection()?.through_ms).toBe(checkpoint);
  expect(f.ref(job.id)).toEqual(ref);
  await expect(sync.send(turn(ref))).rejects.toThrow();
  service.repeatPage = false;
  f.project.valid = false;
  await sync.sync(true);
  expect(f.rows.size).toBe(1);
  expect(sync.connected).toBe(false);
  f.project.valid = true;
  await sync.sync(true);
  expect(f.rows.size).toBe(2);
  expect(f.project.created).toBe(1);
  expect(() => store.connect({ ...who, user: "other" }, () => "id")).toThrow(/different workspace/);
});

test("launch sets the sanitized repo before the first prompt and keeps the same originating project on rediscovery", async () => {
  const { service, sync } = f;
  const args = {
    threadId: "local-id",
    projectId: "Rampage",
    gitRemoteUrl: "https://user:password@github.com/owner/repo.git",
    input: [{ ...text("work"), mentions: [] }],
  };
  service.add("same-repo", { repos: ["owner/repo"] });
  await sync.start();
  await sync.prepare(args);
  expect(service.count("session/set_config_option")).toBe(1);
  expect(service.methods.find((m) => m.method === "session/set_config_option")?.params.value).toBe(
    "owner/repo",
  );
  expect(JSON.stringify(service.methods)).not.toContain("password");
  const ref = f.ref("devin-from-bb-1");
  expect(ref.threadId).toBe(args.threadId);
  await sync.send(turn(ref));
  await sync.sync(true);
  expect(service.count("session/prompt")).toBe(1);
  expect(f.current(ref.providerThreadId).projectId).toBe("Rampage");
  expect(f.current("devin-same-repo").projectId).toBe("depot");
  expect(f.rows.size).toBe(2);
  service.archive(ref.providerThreadId);
  await sync.sync(true);
  expect(f.get(args.threadId).archived).toBe(true);
  service.archive(ref.providerThreadId, false);
  await f.restart();
  expect(f.get(args.threadId)).toMatchObject({ archived: false, projectId: "Rampage" });
  expect(service.count("session/set_config_option")).toBe(1);
  await expect(
    f.sync.prepare({
      ...args,
      threadId: "missing",
      gitRemoteUrl: "git@github.com:invalid/name.git",
    }),
  ).rejects.toThrow(/match/);
  expect(service.count("session/prompt")).toBe(1);
  await f.sync.prepare({ ...args, threadId: "no-repo", gitRemoteUrl: null });
  expect(service.count("session/set_config_option")).toBe(1);
  expect(repoForGitRemote("git@github.com:owner/repo.git")).toBe("owner/repo");
  expect(() => repoForGitRemote("/Users/me/private/repo")).toThrow();
});

test("REST uses bare IDs and includes owned sleeping jobs absent from the live directory", async () => {
  const { service, sync } = f;
  const job = service.add("a".repeat(32), { lifecycle: "suspended" });
  const unrelated = service.add("b".repeat(32), { creator: "someone", lifecycle: "suspended" });
  service.httpOnly.add(job.id);
  service.httpOnly.add(unrelated.id);
  await sync.start();
  const ref = f.ref(job.id);
  expect(f.rows.size).toBe(1);
  expect(f.current(job.id).history.size).toBe(2);
  expect(service.count("session/resume")).toBe(0);
  expect((await sync.validate(ref)).access).toBe("eligible");
  service.httpOnly.clear();
  service.change(job.id, { repos: ["owner/repo"] });
  await sync.sync(true);
  expect(f.rows.size).toBe(1);
  expect(f.ref(job.id)).toEqual(ref);
  expect(sync.view(ref.threadId)?.repos).toEqual(["owner/repo"]);
});

test("an absent page is inconclusive, and a confirmed denial of read access invalidates the retained copy", async () => {
  const { service, sync } = f;
  const job = service.add("private", { creator: "other", assignees: ["me"] });
  await sync.start();
  const ref = f.ref(job.id);
  service.httpOnly.add(job.id);
  service.noDetail.add(job.id);
  await sync.sync(true);
  expect(sync.view(ref.threadId)?.access).toBe("unverified");
  expect(f.current(job.id).history.size).toBe(2);
  service.errors.set("GET /v3/organizations/org-test/sessions/devin-private", 403);
  await sync.sync(true);
  expect(sync.view(ref.threadId)).toBeNull();
  expect(f.rows.size).toBe(0);
  expect(service.writes).toHaveLength(0);
});

test("an unavailable automation catalog pauses ambiguous jobs but retains unrelated eligible sessions", async () => {
  const { service, sync } = f;
  const job = service.add("automatic", { creator: null, automation: "mine", isAutomation: true });
  const personal = service.add("personal");
  await sync.start();
  service.errors.set("GET /v3/organizations/org-test/automations", 403);
  await sync.sync(true);
  expect(sync.summary()).toMatchObject({ online: true, partial: true });
  expect(sync.view(f.ref(job.id).threadId)?.access).toBe("unverified");
  expect(sync.view(f.ref(personal.id).threadId)?.access).toBe("eligible");
  expect(service.writes).toEqual([]);
});

test("a previously unseen job finishing between scans signals once without notifying for old or archived history", async () => {
  const { service, sync } = f;
  service.add("initial", { lifecycle: "suspended" });
  await sync.start();
  const now = Date.now();
  expect(f.store.connection()?.through_ms).toBeGreaterThan(0);
  const fresh = service.add("overnight", {
    createdAt: now,
    updatedAt: now + 1000,
    lifecycle: "suspended",
  });
  service.add("later-page", { lifecycle: "suspended" });
  service.add("already-settled", {
    createdAt: now,
    updatedAt: now + 1000,
    lifecycle: "suspended",
    archived: true,
  });
  await sync.sync(true);
  expect(sync.summary().partial).toBe(false);
  expect(f.store.get(fresh.id)?.lastTurn).toBe("end-1");
  expect(f.current(fresh.id).events.length).toBe(2);
  await f.restart();
  expect(f.current(fresh.id).events).toEqual([
    { kind: "turn.open" },
    { kind: "turn.boundary", status: "completed" },
  ]);
  expect([...f.rows.values()].filter((row) => row.events.length > 0)).toEqual([
    f.current(fresh.id),
  ]);
  expect(service.count("session/resume")).toBe(0);
});

test("disappearing from a complete list suspends a live session before a failing detail request", async () => {
  const { service, sync } = f;
  const job = service.add("missing", { creator: "other", assignees: [who.user], state: "working" });
  await sync.start();
  const ref = f.ref(job.id);
  service.ask(job.id, 45);
  await eventually(() => f.questions.length === 1);
  service.httpOnly.add(job.id);
  service.noDetail.add(job.id);
  service.errors.set("GET /v3/organizations/org-test/sessions/devin-missing", 503);
  await sync.sync(true);
  expect(f.questions[0]?.signal?.aborted).toBe(true);
  expect(sync.view(ref.threadId)?.access).toBe("unverified");
  expect(sync.summary().partial).toBe(true);
  expect(() => sync.checkSend(turn(ref))).toThrow(/read-only/);
  expect(service.count("session/cancel")).toBe(0);
  expect(service.writes).toEqual([]);
  service.errors.clear();
  service.httpOnly.clear();
  service.noDetail.clear();
  await sync.sync(true);
  expect(f.ref(job.id)).toEqual(ref);
  expect(sync.view(ref.threadId)?.access).toBe("eligible");
});

test("real foreground work with a retained archive flag restores the same thread once", async () => {
  const { service, sync } = f;
  const job = service.add("resume-old", {
    lifecycle: "suspended",
    archived: true,
    archivedAt: created + 4000,
  });
  await sync.start();
  const ref = f.ref(job.id);
  expect(f.get(ref.threadId).archived).toBe(true);
  service.change(job.id, { state: "running", lifecycle: "resuming" });
  await sync.sync(true);
  expect(f.ref(job.id)).toEqual(ref);
  expect(f.get(ref.threadId).archived).toBe(false);
  service.change(job.id, { state: "blocked", lifecycle: "running" });
  await sync.sync(true);
  expect(f.get(ref.threadId).archived).toBe(false);
  service.archive(job.id);
  await sync.sync(true);
  expect(f.get(ref.threadId).archived).toBe(true);
  expect(service.writes).toEqual([]);
});

test("when ACP discovery fails, an unavailable REST history cannot hold up another personal job or enable actions", async () => {
  const { service, sync } = f;
  const first = service.add("slow", { lifecycle: "suspended" });
  const other = service.add("second", { lifecycle: "suspended" });
  const assigned = service.add("assigned", {
    creator: "other",
    assignees: [who.user],
    lifecycle: "suspended",
  });
  await sync.start();
  const checkpoint = f.store.connection()?.through_ms;
  for (const job of [first, other, assigned]) {
    service.change(job.id, { lastTurn: "new" });
    service.history.get(job.id)?.push(chat("new", "devin", "update", job.updatedAt));
  }
  service.errors.set("GET /v3/organizations/org-test/sessions/devin-slow/messages", 503);
  service.failList = true;
  await sync.sync(true);
  expect(sync.connected).toBe(false);
  expect(f.current(first.id).history.size).toBe(2);
  expect(f.current(assigned.id).history.size).toBe(2);
  expect(f.current(other.id).history.size).toBe(3);
  expect(f.store.connection()?.through_ms).toBe(checkpoint);
  await expect(sync.send(turn(f.ref(other.id)))).rejects.toThrow();
  expect(service.count("session/prompt")).toBe(0);
  service.errors.clear();
  service.failList = false;
  await sync.sync(true);
  expect(sync.connected).toBe(true);
  for (const job of [first, other, assigned]) expect(f.current(job.id).history.size).toBe(3);
});
