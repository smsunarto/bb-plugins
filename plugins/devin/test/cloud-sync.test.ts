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
