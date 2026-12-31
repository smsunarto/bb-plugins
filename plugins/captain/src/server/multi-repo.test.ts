import { Effect } from "effect";
import * as rungChecks from "./rung-checks.ts";
import { expect, test, vi } from "vite-plus/test";
import { V2Fake, v2Session } from "../../test/tasks-v2-fake.ts";
import {
  makeShipProvider,
  deferred,
  SERVER_HOST,
  writeDrive,
  failRateLimit,
  lastCrew,
  sleep,
} from "../../test/test-host.ts";
import { checks, H1 } from "../../test/review-round.ts";
import { MIGRATIONS } from "./store/migrations.ts";

const id = "proj_a4igmamvyz",
  name = "rampage-backend",
  file = "repos/" + id + ".md",
  key = "RAM-1";
const policy = "Repo: smsunarto/backend";
async function setup() {
  const v2 = new V2Fake();
  v2.links = [];
  v2.comments = [];
  v2.attachments.clear();
  v2.overrides.set("v2ListTaskPullRequests", () => ({
    ...v2.success,
    pullRequests: [],
    unavailableThreadIds: [],
  }));
  v2.teams[0]!.key = "RAM";
  const task = v2.tasks[0]!;
  task.key = key;
  task.description = "Target branch: main\nRemote: direct ship";
  const s = await v2Session({
    v2,
    shipData: makeShipProvider({
      hasCommit: async (repo, head) => repo === "smsunarto/backend" && head === H1,
      readBranchHead: async (_, branch) => (branch === "main" ? "b".repeat(40) : H1),
    }),
  });
  s.host.createdProjects.set(s.host.storageRoot + "/backend", { id, name, hostId: SERVER_HOST });
  await s.ok("repo add " + name + " --unbound");
  writeDrive(s.host, s.captainId, "repos/RAM.md", "Repo: smsunarto/client");
  const write = (body = policy) => writeDrive(s.host, s.captainId, file, body);
  const start = async (selector = name) => {
    const impl = await s.dispatch(key, "Implement", ["--repo", selector]);
    s.host.updateThread(impl, { environmentBranchName: "feature", environmentIsWorktree: true });
    return impl;
  };
  return { ...s, start, write, task };
}
test.each([id, name])("dispatch RAM-1 to %s without inheriting RAM policy", async (selector) => {
  const { start, store, host, captainId, write, ok, task } = await setup();
  const impl = await start(selector);
  expect(host.threads.get(impl)?.projectId).toBe(id);
  expect(store.threadsOnIssue(task.id)).toContainEqual(
    expect.objectContaining({ threadId: impl, bbProjectId: id, taskKey: key }),
  );
  const config = async () =>
    (
      await host.resolveConfig({
        project: { id },
        thread: { id: impl, parentThreadId: captainId },
        pluginMetadata: await host.bb.sdk.threads.getPluginMetadata({ threadId: impl }),
      })
    ).instructions;
  expect(await config()).not.toContain("smsunarto/client");
  write();
  expect(await config()).toContain(policy);
  expect((await ok("repo list --json")).stdout).toContain(file);
  expect(MIGRATIONS.length).toBe(58);
});
test.each(["passed", "skipped"])(
  "ship %s uses the backend and refuses incomplete policy",
  async (verdict) => {
    const { start, store, captainId, write, ok, fail, task, dispatch, host } = await setup();
    await start();
    write();
    let extra = ["--reason", "docs"];
    if (verdict === "passed") {
      await fail("dispatch RAM-1 --role Review --repo RAM");
      expect(store.reviewRound(captainId, task.id)).toBeNull();
      const rev = await dispatch(key, "Review");
      expect(host.threads.get(rev)?.projectId).toBe(id);
      expect(store.reviewRound(captainId, task.id)).toMatchObject({
        bbProjectId: id,
        repo: "smsunarto/backend",
      });
      await ok(["round", "update", key, "--head", H1, "--data", JSON.stringify(checks)]);
      await ok(["report", key, "--body", `Final: 0 findings at ${H1} on ${"b".repeat(40)}`], rev);
      extra = ["--report", store.latestReviewReport(captainId, task.id, rev)!.token!];
    }
    const args = ["verdict", key, "review", verdict, "--ship", "--head", H1, ...extra];
    write("missing");
    expect((await fail(args)).stderr).toContain(file);
    expect(store.asksOf(captainId)).toHaveLength(0);
    write();
    await ok(args);
    expect(JSON.stringify(store.asksOf(captainId))).toContain("smsunarto/backend");
  },
);
test("adopt Review in registered backend", async () => {
  const { host, write, ok, task, store, captainId } = await setup();
  write();
  host.addThread({
    id: "thr_side",
    projectId: id,
    environmentBranchName: "feature",
    status: "idle",
    title: "Side",
  });
  await ok("dispatch RAM-1 --role Review --thread thr_side");
  expect(store.reviewRound(captainId, task.id)?.bbProjectId).toBe(id);
});
test("restart rate-limited backend work on the same project", async () => {
  const { host, start, passes, store } = await setup();
  const impl = await start();
  failRateLimit(host, impl);
  await passes();
  expect(store.fallback(impl)).toMatchObject({ bbProjectId: id, newThreadId: lastCrew(host) });
  expect(lastCrew(host)).not.toBe(impl);
  expect(host.threads.get(lastCrew(host))?.projectId).toBe(id);
});

test("unknown and ambiguous selectors start nothing, distinct attachments block skipped ship", async () => {
  const { host, fail, ok, store, task, start, write, captainId, dispatch } = await setup();
  const args = "dispatch RAM-1 --role Implement --repo ";
  expect((await fail(args + "rampage")).stderr).toContain("Unregistered");
  host.createdProjects.set(host.storageRoot + "/other", {
    id: "proj_other",
    name,
    hostId: SERVER_HOST,
  });
  await ok("repo add proj_other --unbound");
  expect((await fail(args + name)).stderr).toContain("Ambiguous");
  expect(store.threadsOnIssue(task.id)).toEqual([]);
  write();
  await start(id);
  await dispatch(key, "Implement", ["--again", "--repo", "RAM"]);
  expect(
    (await fail("verdict RAM-1 review skipped --reason docs --ship --head " + H1)).stderr,
  ).toContain("multiple checkout projects");
  expect(store.asksOf(captainId)).toEqual([]);
});

test("legacy null bindings and rounds still resolve the bound team policy", async () => {
  const { dispatch, host, ok, task, captainId, store } = await setup();
  const impl = await dispatch(key);
  host.updateThread(impl, { environmentBranchName: "feature", environmentIsWorktree: true });
  host.database().exec("UPDATE issue_threads SET bb_project_id=NULL");
  await dispatch(key, "Review");
  host.database().exec("UPDATE review_rounds SET bb_project_id=NULL");
  await ok(["tell", key, "--role", "Review", "--message", "review"]);
  expect(store.reviewRound(captainId, task.id)).toMatchObject({
    repo: "smsunarto/client",
    bbProjectId: null,
  });
});

test("lost Review response rebuilds the round in the existing backend checkout", async () => {
  const s = await setup();
  await s.start();
  s.write();
  s.host.spawn.onSpawn = () => {
    s.host.threadFaults.list = new Error("list down");
    throw new Error("lost response");
  };
  expect((await s.ok("dispatch RAM-1 --role Review")).stdout).toContain("  starting  ");
  s.host.threadFaults.list = null;
  const reviewer = lastCrew(s.host);
  expect(s.store.reviewRound(s.captainId, s.task.id)).toBeNull();
  s.host.spawn.onSpawn = undefined;
  await s.ok("dispatch RAM-1 --role Review");
  expect(s.store.reviewRound(s.captainId, s.task.id)).toMatchObject({
    bbProjectId: id,
    repo: "smsunarto/backend",
    reviewerThreadId: reviewer,
  });
  expect(lastCrew(s.host)).toBe(reviewer);
});

test.each([
  "Review --repo RAM --base-branch feature",
  "Implement --repo RAM",
  "Review --base-branch feature",
  "Implement --repo " + id,
])("queued %s rechecks the checkout after Implement becomes visible", async (role) => {
  const s = await setup();
  s.write();
  const entered = deferred(),
    release = deferred();
  s.host.spawn.onSpawn = async (threadId) => {
    const thread = s.host.threads.get(threadId)!;
    s.host.threads.delete(threadId);
    entered.resolve();
    await release.promise;
    s.host.threads.set(threadId, thread);
  };
  const first = s.start();
  await entered.promise;
  const reads = () => s.v2.callsOf("v2GetTaskByKey").length;
  const before = reads();
  const second = s.as(("dispatch RAM-1 --role " + role).split(" "));
  // Dispatch waits on the task's guard once it has read the task.
  try {
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(before), { timeout: 2000 });
    await sleep(50);
    if (role.endsWith(id)) s.host.threadFaults.list = new Error("crew refresh failed");
  } finally {
    s.host.spawn.onSpawn = undefined;
    release.resolve();
  }
  const impl = await first;
  const result = await second;
  if (role.endsWith(id)) {
    // Its crew was not read again, but Captain started that thread and knows it.
    expect(result.exitCode, JSON.stringify(result)).toBe(0);
    expect(result.stdout).toContain(`${impl}  Implement  exists`);
    expect(lastCrew(s.host)).toBe(impl);
  } else if (role.includes("--repo")) {
    expect(result.exitCode, JSON.stringify(result)).not.toBe(0);
    expect(result.stdout).toMatch(/match Implement|different project/u);
    expect(lastCrew(s.host)).toBe(impl);
    expect(s.store.reviewRound(s.captainId, s.task.id)).toBeNull();
  } else {
    expect(result.exitCode, result.stderr).toBe(0);
    expect(s.store.reviewRound(s.captainId, s.task.id)?.bbProjectId).toBe(id);
  }
});

test("a refused spawn suggests a retry pinned to the requested checkout", async () => {
  const s = await setup();
  s.host.spawn.mode = "refuse";
  const result = await s.fail("dispatch RAM-1 --role Implement --repo " + name);
  expect(result.stdout).toContain("rerun bb captain dispatch RAM-1 --role Implement --repo " + id);
  s.host.spawn.mode = "ok";
  await s.ok("dispatch RAM-1 --role Implement --repo " + id);
  expect(s.host.threads.get(lastCrew(s.host))?.projectId).toBe(id);
});

test("a pending legacy fallback with no project restarts in the bound checkout", async () => {
  const s = await setup();
  const impl = await s.dispatch(key);
  failRateLimit(s.host, impl);
  s.host.spawn.mode = "refuse";
  await s.passes();
  expect(s.store.fallback(impl)).toMatchObject({ bbProjectId: "proj_plugins", newThreadId: null });
  s.host.database().exec("UPDATE fallbacks SET bb_project_id=NULL");
  s.host.spawn.mode = "ok";
  await s.passes();
  const replacement = lastCrew(s.host);
  expect(replacement).not.toBe(impl);
  expect(s.store.fallback(impl)).toMatchObject({ bbProjectId: null, newThreadId: replacement });
  expect(s.host.threads.get(replacement)?.projectId).toBe("proj_plugins");
});

test("Review rechecks an Implement that finished while preflight was checking rungs", async () => {
  const s = await setup();
  s.write();
  const entered = deferred(),
    release = deferred();
  const create = rungChecks.createCheckReader;
  const hook = vi.spyOn(rungChecks, "createCheckReader").mockImplementationOnce((...args) => {
    const reader = create(...args);
    return {
      ...reader,
      rungCheck: (input) => {
        entered.resolve();
        return Effect.andThen(
          Effect.promise(() => release.promise),
          reader.rungCheck(input),
        );
      },
    };
  });
  const review = s.as("dispatch RAM-1 --role Review --repo RAM --base-branch feature".split(" "));
  let impl;
  try {
    await entered.promise;
    impl = await s.start();
    expect(s.host.threads.get(impl)?.projectId).toBe(id);
  } finally {
    hook.mockRestore();
    release.resolve();
  }
  const result = await review;
  expect(result.exitCode, JSON.stringify(result)).not.toBe(0);
  expect(result.stdout).toContain("must match Implement");
  expect(s.store.reviewRound(s.captainId, s.task.id)).toBeNull();
  expect(lastCrew(s.host)).toBe(impl);
});

test("the exhausted-pool override starts Implement in the selected backend", async () => {
  const s = await setup();
  s.host.pool.status = {
    routing: { claude: true, codex: true },
    accounts: ["claude", "codex"].map((provider) => ({
      provider,
      status: "exhausted",
      enabled: true,
    })),
  };
  const result = await s.fail("dispatch RAM-1 --role Implement --repo " + name);
  const hint = "dispatch RAM-1 --role Implement --repo " + id + " --rung <n>";
  expect(result.stdout).toContain(hint);
  expect(s.store.threadsOnIssue(s.task.id)).toHaveLength(0);
  await s.ok(hint.replace("<n>", "1"));
  expect(s.host.threads.get(lastCrew(s.host))?.projectId).toBe(id);
});

test("standalone Review guidance keeps an explicitly requested checkout", async () => {
  const s = await setup();
  const result = await s.fail("dispatch RAM-1 --role Review --repo " + name);
  expect(result.stdout).toContain("Implement --repo " + id + " first");
  expect(result.stdout).toContain("Review --repo " + id + " --base-branch");
});
