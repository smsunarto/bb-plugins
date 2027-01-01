import { expect, test } from "vite-plus/test";
import { V2Fake, v2Session } from "../../test/tasks-v2-fake.ts";
import {
  makeShipProvider,
  SERVER_HOST,
  writeDrive,
  failRateLimit,
  lastCrew,
} from "../../test/test-host.ts";
import { checks, H1 } from "../../test/review-round.ts";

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
