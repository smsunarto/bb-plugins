import { expect, test } from "vite-plus/test";
import { V2Fake, v2Session, task as makeTask } from "../../test/tasks-v2-fake.ts";
import {
  makeCompare,
  makeShipProvider,
  SERVER_HOST,
  writeDrive,
  newCaptain,
} from "../../test/test-host.ts";
import { checks } from "../../test/review-round.ts";
import { sameRepo } from "../core/brief.ts";

/** Argus: one bb project whose main folder is the monorepo and which also holds the engine. */
const ARGUS = "proj_argus";
const ENGINE_PROJECT = "proj_engine_deleted";
const MONO = "Argus-Labs/monorepo";
const ENGINE = "Argus-Labs/world-engine";
const FILE = `repos/${ARGUS}.md`;
const BOTH = `Repo: ${MONO}\nRepo: ${ENGINE}`;
/** Different on purpose: a base branch read from the wrong repo is not there. */
const BRANCHES: Record<string, string> = { [MONO]: "main", [ENGINE]: "develop" };
const BASES: Record<string, string> = { [MONO]: "b".repeat(40), [ENGINE]: "e".repeat(40) };
const MONO_HEAD = "1".repeat(40);
const ENGINE_HEAD = "2".repeat(40);

/** A brief that leaves the target to the repo's default branch. */
const PLAIN = "Remote: yes";

async function setup(policy = BOTH, spawnDeadlineMs?: number) {
  const v2 = new V2Fake();
  v2.links = [];
  v2.comments = [];
  v2.attachments.clear();
  v2.overrides.set("v2ListTaskPullRequests", () => ({
    ...v2.success,
    pullRequests: [],
    unavailableThreadIds: [],
  }));
  v2.teams[0]!.key = "MONO";
  const engine = v2.addTeam("WORLD", ENGINE_PROJECT);
  const mono = Object.assign(v2.tasks[0]!, {
    key: "MONO-1",
    description: `Target branch: main\n${PLAIN}\nRepo: ${MONO}`,
  });
  const world = Object.assign(makeTask(20), {
    key: "WORLD-1",
    description: `Target branch: develop\n${PLAIN}\nRepo: ${ENGINE}`,
    organizationId: engine.organizationId,
    teamId: engine.teamId,
  });
  v2.tasks = [mono, world];
  /** What is pushed: branch heads by repo. */
  const pushed: Record<string, Record<string, string>> = { [MONO]: {}, [ENGINE]: {} };
  /** GitHub does not care about capitals in a repo's name. */
  const named = (repo: string) => Object.keys(pushed).find((name) => sameRepo(name, repo))!;
  const headIn = (repo: string, head: string) => Object.values(pushed[named(repo)]!).includes(head);
  const pr = (repo: string, head: string) => ({
    number: repo === MONO ? 11 : 22,
    title: "change",
    url: `https://github.com/${repo}/pull/${repo === MONO ? 11 : 22}`,
    state: "open" as const,
    baseBranch: BRANCHES[repo]!,
    headSha: head,
  });
  const s = await v2Session({
    v2,
    spawnDeadlineMs,
    shipData: makeShipProvider({
      readRepoInfo: async (repo) => ({
        nameWithOwner: named(repo),
        isFork: false,
        parent: null,
        defaultBranch: BRANCHES[named(repo)]!,
      }),
      readBranchHead: async (repo, branch) =>
        branch === BRANCHES[named(repo)]
          ? BASES[named(repo)]!
          : (pushed[named(repo)]![branch] ?? null),
      hasCommit: async (repo, head) => headIn(repo, head),
      findPullRequestForHead: async (repo, head) => (headIn(repo, head) ? pr(repo, head) : null),
      readPullRequest: async (repo, number) =>
        number === pr(repo, "").number ? pr(repo, Object.values(pushed[repo]!)[0]!) : null,
      readCompare: async (repo, base, head) => {
        expect([base, headIn(repo, head)]).toEqual([BRANCHES[named(repo)], true]);
        return makeCompare(head);
      },
    }),
  });
  const { host, captainId } = s;
  const addProject = (id: string, name: string) =>
    host.createdProjects.set(`${host.storageRoot}/${name}`, { id, name, hostId: SERVER_HOST });
  addProject(ARGUS, "argus");
  addProject(ENGINE_PROJECT, "world-engine");
  await s.ok("repo remove MONO");
  await s.ok(`repo add ${ARGUS} --team MONO`);
  await s.ok(`repo add ${ENGINE_PROJECT} --team WORLD`);
  const deleteProject = (id = ENGINE_PROJECT, name = "world-engine") => {
    host.deletedProjects.add(id);
    host.createdProjects.delete(`${host.storageRoot}/${name}`);
  };
  /** Run the command a refusal prints, as it is printed. */
  const runFix = (refused: { stdout: string; stderr: string }) =>
    s.ok(/bb captain (.+?)$/mu.exec(refused.stdout + refused.stderr)![1]!);
  const write = (file: string, body: string) => writeDrive(host, captainId, file, body);
  write("repos/MONO.md", `Repo: ${MONO}`);
  write("repos/WORLD.md", `Repo: ${ENGINE}`);
  if (policy) write(FILE, policy);
  const implement = async (key: string, branch: string, project = ARGUS) => {
    const id = await s.dispatch(key, "Implement", ["--repo", project]);
    host.updateThread(id, { environmentBranchName: branch, environmentIsWorktree: true });
    return id;
  };
  const review = async (key: string, issue: string, head: string, base: string) => {
    const id = await s.dispatch(key, "Review");
    await s.ok(["round", "update", key, "--head", head, "--data", JSON.stringify(checks)]);
    await s.ok(["report", key, "--body", `Final: 0 findings at ${head} on ${base}`], id);
    return { id, token: s.store.latestReviewReport(captainId, issue, id)!.token! };
  };
  const round = (issue: string) => s.store.reviewRound(captainId, issue);
  const pass = (key: string, head: string, token: string) =>
    `verdict ${key} review passed --head ${head} --report ${token} --ship`;
  const skip = (key: string, head: string, ship = " --ship") =>
    `verdict ${key} review skipped --reason docs --head ${head}${ship}`;
  return {
    ...s,
    mono,
    world,
    pushed,
    addProject,
    deleteProject,
    runFix,
    write,
    implement,
    review,
    round,
    pass,
    skip,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const shipRepos = (s: Setup) =>
  Object.fromEntries(
    s.store.asksOf(s.captainId).map((ask) => {
      const { repo, head, targetBranch } = JSON.parse(ask.shipData!);
      return [ask.taskKey, { repo, head, targetBranch }];
    }),
  );

test("a brief that names another repo needs a new round, which starts from nothing", async () => {
  const s = await setup();
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.implement("WORLD-1", "work");
  s.pushed[MONO]!["work"] = MONO_HEAD;
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  const first = await s.review("WORLD-1", s.world.id, MONO_HEAD, BASES[MONO]!);
  const finding = { id: "F1", severity: "low", blocker: false, detail: "typo" };
  const data = JSON.stringify({ findings: [finding], acceptedDecisions: ["x"] });
  await s.ok(["round", "update", "WORLD-1", "--head", MONO_HEAD, "--data", data]);
  await s.ok(s.pass("WORLD-1", MONO_HEAD, first.token));
  const old = s.round(s.world.id)!;
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  const why = `WORLD-1 is in ${ENGINE}, but its review round is on ${MONO}`;
  const refused = [];
  for (const cmd of [
    s.pass("WORLD-1", MONO_HEAD, first.token),
    "round rescope WORLD-1 --reason moved",
    "tell WORLD-1 --role Review --message recheck",
  ])
    refused.push(await s.fail(cmd));
  for (const { stdout, stderr } of refused) expect(stdout + stderr).toContain(why);
  expect(s.round(s.world.id)).toEqual(old);
  await s.runFix(refused[0]!);
  const moved = s.round(s.world.id)!;
  expect(moved).toMatchObject({
    round: 2,
    repo: ENGINE,
    targetRepo: ENGINE,
    baseRef: "develop",
    baseSha: BASES[ENGINE],
    currentSha: ENGINE_HEAD,
    priorSha: null,
    priorBase: null,
    finalRound: false,
    findings: [],
    dispositions: {},
    acceptedDecisions: [],
    checkEvidence: [],
    sourceReportToken: null,
    rescopeReason: `moved from ${MONO}`,
  });
  expect(moved.reviewerThreadId).not.toBe(first.id);
  // The question on the old repo grants nothing any more, and the old report passes nothing.
  expect(s.store.asksOf(s.captainId)).toMatchObject([{ answer: "Superseded" }]);
  expect((await s.fail(s.pass("WORLD-1", ENGINE_HEAD, first.token))).stderr).toContain("stale");
});

test("a final round moves to another repo only with the user's Fix & check, once", async () => {
  const s = await setup();
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.implement("WORLD-1", "work");
  s.pushed[MONO]!["work"] = MONO_HEAD;
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.dispatch("WORLD-1", "Review");
  const makeFinal = (head: string) =>
    s.ok(`round update WORLD-1 --head ${head} --data {"finalRound":true}`);
  await makeFinal(MONO_HEAD);
  const old = s.round(s.world.id)!;
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  const move = `dispatch WORLD-1 --role Review --again --repo ${ARGUS} --base-branch work`;
  const refused = await s.fail(move);
  expect(refused.stdout).toContain(
    `WORLD-1 is in ${ENGINE}, but its final review round is on ${MONO}`,
  );
  expect(refused.stdout).toContain("make a new task");
  expect(refused.stdout).toContain(
    `once they answer Fix & check, start a new round there from nothing with bb captain ${move}`,
  );
  const ask = /bb captain (ask .+?);/u.exec(refused.stdout)![1]!;
  await s.ok(ask.match(/"[^"]*"|\S+/gu)!.map((word) => word.replaceAll('"', "")));
  const { id } = s.store.asksOf(s.captainId)[0]!;
  const approved = `${move} --after-ask ${id}`;
  expect((await s.fail(approved)).stdout).toContain("invalid final round approval");
  s.host.setNow(old.updatedAt + 1000);
  s.store.answerAsk(id, "Fix & check", "user", old.updatedAt + 500);
  // The answer counts only when it is named.
  expect((await s.fail(move)).stdout).toContain("--after-ask <id>");
  expect(s.round(s.world.id)).toEqual(old);
  // It is used up before the thread starts, so a failed start needs no second answer.
  s.host.spawn.beforeCreate = () => {
    s.host.spawn.beforeCreate = undefined;
    throw Object.assign(new Error("no such model"), { status: 422 });
  };
  const failed = await s.fail(approved);
  expect(s.round(s.world.id)).toMatchObject({
    round: 2,
    repo: ENGINE,
    finalRound: false,
    reviewerThreadId: "",
    rescopeReason: `After ${id}: moved from ${MONO}`,
  });
  expect((await s.fail(approved)).stdout).toContain("--after-ask requires a final round");
  await s.runFix(failed);
  expect(s.round(s.world.id)!.reviewerThreadId).not.toBe("");
  await makeFinal(ENGINE_HEAD);
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  expect((await s.fail(approved)).stdout).toContain("invalid final round approval");
});

test("a Captain with only the new project takes on a team bound to a deleted one", async () => {
  const s = await setup();
  const other = await newCaptain(s.host, ["--name", "Argus", "--repo", ARGUS]);
  const run = (cmd: string) => s.run(cmd.split(" "), other);
  s.deleteProject();
  const command = `repo add ${ENGINE_PROJECT} --team WORLD --captain ${other}`;
  const refused = async (cmd: string) => {
    const r = await run(cmd);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain(`fix: bb captain ${command}`);
  };
  // Archived, the Captain that had the team still knows its project.
  s.store.archiveCaptain(s.captainId, 1);
  await refused("claim WORLD-1");
  await refused("dispatch WORLD-1 --role Implement");
  await refused("create --project WORLD --title New");
  const unknown = await run(`repo add proj_never_seen --team WORLD`);
  expect(unknown.stderr).toContain("no bb project is");
  const noTeam = await run(`repo add ${ENGINE_PROJECT}`);
  expect(noTeam.stderr).toContain("no bb project is");
  for (const cmd of [command, "claim WORLD-1", "create --project WORLD --title New"])
    expect(await run(cmd)).toMatchObject({ exitCode: 0 });
  writeDrive(s.host, other, FILE, BOTH);
  const named = await run("dispatch WORLD-1 --role Implement");
  const fix = `dispatch WORLD-1 --role Implement --repo ${ARGUS}`;
  expect(named.stdout).toContain(`fix: bb captain ${fix}`);
  expect(await run(fix)).toMatchObject({ exitCode: 0 });
});

test("the command for a deleted project is not guessed from several repos", async () => {
  const s = await setup();
  s.write(FILE, `Repo: ${MONO}`);
  s.deleteProject();
  const unclear = `Repo: ${MONO}\nRepo:${ENGINE}`;
  for (const [file, named] of [
    [BOTH, ""],
    [BOTH, BOTH],
    [unclear, ""],
  ]) {
    s.write("repos/WORLD.md", file!);
    s.world.description = `${PLAIN}\n${named}`;
    const { stdout } = await s.fail("dispatch WORLD-1 --role Implement");
    expect(stdout).toContain(`line of its repo in WORLD-1's brief, then dispatch again`);
    expect(stdout).not.toContain(`--repo ${ARGUS}`);
  }
  // Nor is a project named whose own file cannot be read.
  s.write(FILE, unclear);
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  const { stdout } = await s.fail("dispatch WORLD-1 --role Implement");
  expect(stdout).toContain("dispatch again with --repo and the ID of the live bb project");
});

test("Implement started again in the live project is what Review and ship use", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "old-work", ENGINE_PROJECT);
  s.deleteProject();
  // Neither without --again nor without --repo does it start another thread there.
  await s.runFix(await s.fail(`dispatch WORLD-1 --role Implement --repo ${ARGUS}`));
  await s.runFix(await s.fail("dispatch WORLD-1 --role Implement --again"));
  const id = s.store.threadsOnIssue(s.world.id).map((row) => row.threadId);
  expect(id).toHaveLength(3);
  for (const thread of await s.host.bb.sdk.threads.list({ projectId: ARGUS, limit: 50 }))
    if (id.includes(thread.id))
      s.host.updateThread(thread.id, {
        environmentBranchName: "new-work",
        environmentIsWorktree: true,
      });
  for (const link of s.v2.links.slice(1)) link.attachedAt = "2027-01-01T00:00:00Z";
  s.pushed[ENGINE]!["new-work"] = ENGINE_HEAD;
  await s.ok(s.skip("WORLD-1", ENGINE_HEAD));
  expect(shipRepos(s)).toMatchObject({ "WORLD-1": { repo: ENGINE } });
  await s.dispatch("WORLD-1", "Review");
  expect(s.round(s.world.id)).toMatchObject({ bbProjectId: ARGUS, branch: "new-work" });
});
