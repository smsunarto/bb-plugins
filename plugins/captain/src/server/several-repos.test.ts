import { expect, test, vi } from "vite-plus/test";
import { V2Fake, v2Session, task as makeTask } from "../../test/tasks-v2-fake.ts";
import {
  crewSpawns,
  makeCompare,
  makeShipProvider,
  SERVER_HOST,
  writeDrive,
  newCaptain,
} from "../../test/test-host.ts";
import { checks } from "../../test/review-round.ts";
import { asksTag } from "../contract/rpc.ts";
import { saveRound } from "./rounds.ts";
import { readRepoLines, sameRepo } from "../core/brief.ts";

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

test("two repos of one project are reviewed and asked about at the same time", async () => {
  const s = await setup();
  await s.implement("MONO-1", "mono-work");
  await s.implement("WORLD-1", "world-work");
  s.pushed[MONO]!["mono-work"] = MONO_HEAD;
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  const world = await s.review("WORLD-1", s.world.id, ENGINE_HEAD, BASES[ENGINE]!);
  const mono = await s.review("MONO-1", s.mono.id, MONO_HEAD, BASES[MONO]!);
  expect(s.round(s.world.id)).toMatchObject({
    bbProjectId: ARGUS,
    repo: ENGINE,
    targetRepo: ENGINE,
    branch: "world-work",
    baseRef: "develop",
    baseSha: BASES[ENGINE],
    currentSha: ENGINE_HEAD,
  });
  expect(s.round(s.mono.id)).toMatchObject({
    bbProjectId: ARGUS,
    repo: MONO,
    baseRef: "main",
    baseSha: BASES[MONO],
    currentSha: MONO_HEAD,
  });
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, world.token));
  await s.ok(s.pass("MONO-1", MONO_HEAD, mono.token));
  expect(shipRepos(s)).toEqual({
    "MONO-1": { repo: MONO, head: MONO_HEAD, targetBranch: "main" },
    "WORLD-1": { repo: ENGINE, head: ENGINE_HEAD, targetBranch: "develop" },
  });
  const ask = s.store.asksOf(s.captainId).find((each) => each.taskKey === "WORLD-1")!;
  const shown = JSON.parse((await s.ok(`ask show ${ask.id} --json`)).stdout);
  expect(shown.results[0]).toMatchObject({ shipRepo: ENGINE });
  for (const { shipData } of s.store.asksOf(s.captainId))
    expect(JSON.parse(shipData!)).toMatchObject({ unavailableReason: null });
});

test("Review in a project with several repos starts on the main folder's default branch", async () => {
  const s = await setup();
  await s.implement("MONO-1", "mono-work");
  await s.implement("WORLD-1", "world-work");
  s.pushed[MONO]!["mono-work"] = MONO_HEAD;
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  for (const key of ["WORLD-1", "MONO-1"]) {
    await s.dispatch(key, "Review");
    expect(crewSpawns(s.host).at(-1)).toMatchObject({
      environment: { workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } },
    });
  }
  // With one listed repo, on the task's branch.
  s.write(FILE, `Repo: ${MONO}`);
  await s.dispatch("MONO-1", "Review", ["--again"]);
  expect(crewSpawns(s.host).at(-1)).toMatchObject({
    environment: { workspace: { baseBranch: { kind: "named", name: "mono-work" } } },
  });
});

test("a skipped review opens its question on the repo the brief names", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "world-work");
  await s.implement("MONO-1", "mono-work");
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  s.pushed[MONO]!["mono-work"] = MONO_HEAD;
  await s.ok(s.skip("WORLD-1", ENGINE_HEAD));
  await s.ok(s.skip("MONO-1", MONO_HEAD));
  expect(shipRepos(s)).toMatchObject({ "WORLD-1": { repo: ENGINE }, "MONO-1": { repo: MONO } });
});

/** A task whose branch and commit are in the monorepo alone, though it belongs to the engine. */
async function strayWork(brief: string, policy = BOTH) {
  const s = await setup();
  await s.implement("WORLD-1", "work");
  s.write(FILE, policy);
  s.world.description = brief;
  s.pushed[MONO]!["work"] = MONO_HEAD;
  const refused = async (...texts: string[]) => {
    for (const cmd of [
      `dispatch WORLD-1 --role Implement --again --repo ${ARGUS}`,
      "dispatch WORLD-1 --role Review",
      s.skip("WORLD-1", MONO_HEAD),
    ]) {
      const { stdout, stderr } = await s.fail(cmd);
      for (const text of texts) expect(stdout + stderr).toContain(text);
    }
    expect(s.round(s.world.id)).toBeNull();
    expect(s.store.asksOf(s.captainId)).toEqual([]);
  };
  return { ...s, refused };
}
const WRITE = `write "Repo: ${MONO}" or "Repo: ${ENGINE}" in WORLD-1's brief`;

test("a branch and commit in one listed repo do not choose it: the brief must name the repo", async () => {
  const s = await strayWork(PLAIN);
  await s.refused(`${FILE} lists several repos, and WORLD-1's brief names none`, WRITE);
  // Named, the task goes to its own repo, which does not have the branch yet.
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  expect((await s.fail("dispatch WORLD-1 --role Review")).stdout).toContain(
    `missing or unpushed work on ${ENGINE}`,
  );
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.dispatch("WORLD-1", "Review");
  expect(s.round(s.world.id)).toMatchObject({ repo: ENGINE, currentSha: ENGINE_HEAD });
});

const NAMES_ANOTHER = [
  ["a repo the file does not list", "Repo: Argus-Labs/other", "names Argus-Labs/other, which"],
  ["two repos", BOTH, "brief names 2 repos"],
  ["two repos, one after an open comment", BOTH.replace("\n", "\nA `<!--`\n"), "names 2 repos"],
] as const;

test.each(NAMES_ANOTHER)("a brief that names %s is refused", async (_, line, text) => {
  await (await strayWork(`${PLAIN}\n${line}`)).refused(text, WRITE);
  const one = await strayWork(`${PLAIN}\n> Fix \`<!--\`\n\n${line}`, `Repo: ${MONO}`);
  await one.refused(text, `write "Repo: ${MONO}" in WORLD-1's brief`);
});

test.each([
  `Repo: \`${ENGINE}\``,
  `Repo:${ENGINE}`,
  `Repo:  ${ENGINE}`,
  `repo: ${ENGINE}`,
  `- Repo: ${ENGINE}`,
  `**Repo:** ${ENGINE}`,
  `Repo: https://github.com/${ENGINE}`,
  `Repo: ${ENGINE} (its cli folder)`,
  `> Repo: ${ENGINE}`,
  `    Repo: ${ENGINE}`,
  `\`\`\`\nRepo: ${ENGINE}\n\`\`\``,
])("a brief's line that is not exactly Repo: owner/name names no repo: %s", async (line) => {
  await (await strayWork(`${PLAIN}\n\n${line}`)).refused("brief names none", WRITE);
  const one = await strayWork(`${PLAIN}\n\n${line}`, `Repo: ${MONO}`);
  await one.dispatch("WORLD-1", "Review");
  expect(one.round(one.world.id)).toMatchObject({ repo: MONO, currentSha: MONO_HEAD });
});

test("spaces around a Repo: line do not matter, up to three in front", () => {
  expect(readRepoLines(`   Repo: ${ENGINE}  \r\n`)).toEqual({ repos: [ENGINE], unreadable: [] });
});

test("a long line of marks is read at once", () => {
  const start = performance.now();
  readRepoLines(`${"#".repeat(30)} heading\nRepo: ${"a.".repeat(20000)}`);
  expect(performance.now() - start).toBeLessThan(500);
});

test.each([`Repo: \`${ENGINE}\``, `Repo:${ENGINE}`, `repo: ${ENGINE}`])(
  "a project's file with a Repo: line it cannot read is refused, also when it is the only one: %s",
  async (line) => {
    for (const file of [`Repo: ${MONO}\n${line}`, line])
      await (await strayWork(PLAIN, file)).refused(`cannot read "${line}"`);
  },
);

test.each([`Repo: ${MONO}\nRepo: Argus-Labs/other`, `Repo: ${MONO}`])(
  "a round on a repo the file no longer lists is refused, not replaced: %s",
  async (file) => {
    const s = await setup();
    await s.implement("WORLD-1", "work");
    for (const repo of [MONO, ENGINE]) s.pushed[repo]!["work"] = ENGINE_HEAD;
    await s.dispatch("WORLD-1", "Review");
    s.world.description = `${PLAIN}\nRepo: ${MONO}`;
    s.write(FILE, file);
    for (const cmd of [s.skip("WORLD-1", ENGINE_HEAD), "tell WORLD-1 --role Review --message x"]) {
      const { stdout, stderr } = await s.fail(cmd);
      expect(stdout + stderr).toContain(
        `WORLD-1 is in ${MONO}, but its review round is on ${ENGINE}`,
      );
    }
    expect(s.store.asksOf(s.captainId)).toEqual([]);
    expect(s.round(s.world.id)).toMatchObject({ repo: ENGINE });
  },
);

test("a ship question on another repo is replaced, not reused", async () => {
  const s = await setup();
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.implement("WORLD-1", "work");
  s.pushed[MONO]!["work"] = ENGINE_HEAD;
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.ok(s.skip("WORLD-1", ENGINE_HEAD));
  await s.ok(s.skip("WORLD-1", ENGINE_HEAD));
  expect(s.store.asksOf(s.captainId)).toHaveLength(1);
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  await s.ok(s.skip("WORLD-1", ENGINE_HEAD));
  const [old, current] = s.store.asksOf(s.captainId);
  expect(old).toMatchObject({ answer: "Superseded", answeredBy: "captain" });
  expect(current).toMatchObject({ answer: null });
  expect(shipRepos(s)["WORLD-1"]).toMatchObject({ repo: ENGINE });
  // A Ship given for the other repo does not cover this one either.
  s.host.database().prepare("UPDATE asks SET answer='Ship' WHERE id=?").run(current!.id);
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.ok(s.skip("WORLD-1", ENGINE_HEAD));
  expect(s.store.asksOf(s.captainId)).toHaveLength(3);
  expect(shipRepos(s)["WORLD-1"]).toMatchObject({ repo: MONO });
});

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

/** A skipped review's open question on the monorepo, though the brief names the engine now. */
async function movedBrief(key: "MONO-1" | "WORLD-1" = "WORLD-1", spawnDeadlineMs?: number) {
  const s = await setup(BOTH, spawnDeadlineMs);
  const task = key === "MONO-1" ? s.mono : s.world;
  task.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.implement(key, "work");
  s.pushed[MONO]!["work"] = MONO_HEAD;
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.ok(s.skip(key, MONO_HEAD));
  task.description = `${PLAIN}\nRepo: ${ENGINE}`;
  const question = () => s.store.asksOf(s.captainId)[0]!;
  expect(question()).toMatchObject({ answer: null });
  return { ...s, question };
}

test("a first round on another repo closes the open ship question, and its Captain is told", async () => {
  const s = await movedBrief();
  await s.dispatch("WORLD-1", "Review");
  expect(s.round(s.world.id)).toMatchObject({ round: 1, repo: ENGINE });
  expect(s.question()).toMatchObject({ answer: "Superseded", answeredBy: "captain" });
  await s.passes();
  expect(s.question().answerDeliveredAt).not.toBeNull();
});

test("a verdict without --ship closes the question on another repo, and keeps one on its own", async () => {
  const s = await movedBrief();
  const skip = s.skip("WORLD-1", MONO_HEAD, "");
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.ok(skip);
  expect(s.question()).toMatchObject({ answer: null });
  s.world.description = PLAIN;
  expect((await s.fail(skip)).stderr).toContain(WRITE);
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  s.pushed[ENGINE]!["work"] = MONO_HEAD;
  await s.ok(skip);
  expect(s.question()).toMatchObject({ answer: "Superseded" });
});

test("a question stored without its repo counts only in a project with one repo", async () => {
  const s = await movedBrief();
  s.pushed[ENGINE]!["work"] = MONO_HEAD;
  const forget = () =>
    s.host.database().exec("UPDATE asks SET ship_data=NULL WHERE answer IS NULL");
  const open = () => s.store.asksOf(s.captainId).filter((ask) => ask.answer === null);
  forget();
  const { id } = s.question();
  s.write(FILE, `Repo: ${ENGINE}`);
  await s.ok(s.skip("WORLD-1", MONO_HEAD));
  expect(open()).toMatchObject([{ id }]);
  s.write(FILE, BOTH);
  await s.ok(s.skip("WORLD-1", MONO_HEAD));
  expect(s.question()).toMatchObject({ id, answer: "Superseded" });
  expect(open()).toHaveLength(1);
  // The round closes one as well.
  forget();
  await s.dispatch("WORLD-1", "Review");
  expect(open()).toEqual([]);
});

test("a saved round and the questions it closes are one change, and the banner is refreshed", async () => {
  const s = await movedBrief();
  const evict = vi.spyOn(s.host.server.ship, "evict");
  const seen = s.invalidations().length;
  await s.dispatch("WORLD-1", "Review");
  expect(evict).toHaveBeenCalledWith(s.question().id);
  expect(s.invalidations().slice(seen)).toContain(asksTag(s.captainId));
  // A round that cannot be saved closes nothing.
  const round = s.round(s.world.id)!;
  s.host.database().exec("UPDATE asks SET answer=NULL, answered_by=NULL, answered_at=NULL");
  const deps = { ...s.host.server, bb: s.host.bb, now: s.host.now, wakeCheck: vi.fn() };
  expect(() => saveRound(deps, { ...round, version: round.version - 1 }, 1)).toThrow(/UNIQUE/u);
  expect(s.question()).toMatchObject({ answer: null });
  expect(deps.wakeCheck).not.toHaveBeenCalled();
  saveRound(deps, round, 1);
  expect(s.question()).toMatchObject({ answer: "Superseded" });
  expect(deps.wakeCheck).toHaveBeenCalled();
});

test("another Captain's round on another repo closes the open ship question too", async () => {
  const s = await movedBrief("MONO-1");
  const other = await newCaptain(s.host, ["--name", "Argus", "--repo", ARGUS]);
  writeDrive(s.host, other, FILE, BOTH);
  await s.ok("release MONO-1");
  const dispatch = "dispatch MONO-1 --role Review --base-branch work".split(" ");
  expect(await s.run(dispatch, other)).toMatchObject({ exitCode: 0 });
  expect(s.store.reviewRound(other, s.mono.id)).toMatchObject({ repo: ENGINE });
  expect(s.question()).toMatchObject({ answer: "Superseded" });
});

test("a Review thread that bb confirms late closes the question on the old repo", async () => {
  const s = await movedBrief("WORLD-1", 1000);
  const gate = Promise.withResolvers<void>();
  s.host.spawn.beforeCreate = () => {
    s.host.spawn.beforeCreate = undefined;
    return gate.promise;
  };
  expect((await s.ok("dispatch WORLD-1 --role Review")).stdout).toContain("starting");
  expect(s.question()).toMatchObject({ answer: null });
  gate.resolve();
  await vi.waitFor(() => expect(s.round(s.world.id)).toMatchObject({ repo: ENGINE }));
  expect(s.question()).toMatchObject({ answer: "Superseded" });
});

test("a new round on another repo does not take the old baseline along", async () => {
  const s = await setup();
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  for (const repo of [MONO, ENGINE]) s.pushed[repo]!["parent"] = "9".repeat(40);
  s.pushed[MONO]!["work"] = MONO_HEAD;
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  const first = "dispatch WORLD-1 --role Review --base-branch work --baseline parent --repo ";
  await s.ok(first + ARGUS);
  expect(s.round(s.world.id)).toMatchObject({ repo: MONO, baseRef: "parent" });
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  await s.runFix(await s.fail("round rescope WORLD-1 --reason moved"));
  const base = { repo: ENGINE, baseRef: "develop", baseSha: BASES[ENGINE] };
  expect(s.round(s.world.id)).toMatchObject(base);
  s.pushed[ENGINE]!["work"] = "8".repeat(40);
  await s.ok("round rescope WORLD-1 --reason again");
  expect(s.round(s.world.id)).toMatchObject({ ...base, currentSha: "8".repeat(40) });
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

test("Request changes on the ship ask opens a round where it was, and moves none to another repo", async () => {
  const s = await setup();
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.implement("WORLD-1", "work");
  s.pushed[MONO]!["work"] = MONO_HEAD;
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.dispatch("WORLD-1", "Review");
  await s.ok(`round update WORLD-1 --head ${MONO_HEAD} --data {"finalRound":true}`);
  const old = s.round(s.world.id)!;
  const { id } = s.store.openAsk({
    captainId: s.captainId,
    taskKey: "WORLD-1",
    issueId: s.world.id,
    kind: "ship",
    head: MONO_HEAD,
    verdict: "passed",
    text: "Ship it?",
    detail: "Review passed",
    options: ["Ship", "Hold"],
    askedAt: old.updatedAt + 100,
  });
  const words = { feedback: "Move the button" };
  s.store.answerAsk(id, "Request changes", "user", old.updatedAt + 500, words);
  s.host.setNow(old.updatedAt + 1000);
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  const move = `dispatch WORLD-1 --role Review --again --repo ${ARGUS} --base-branch work --after-ask ${id}`;
  const refused = (await s.fail(move)).stdout;
  expect(refused).toContain("invalid final round approval");
  expect(refused).not.toContain("Request changes");
  expect(s.round(s.world.id)).toEqual(old);
  // The answer is still good for a round on the repo it was about.
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.ok(`round rescope WORLD-1 --after-ask ${id} --reason changes`);
  expect(s.round(s.world.id)).toMatchObject({ round: 2, repo: MONO, finalRound: false });
});

test("a final round on the same repo still needs the user", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "work");
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.dispatch("WORLD-1", "Review");
  await s.ok(`round update WORLD-1 --head ${ENGINE_HEAD} --data {"finalRound":true}`);
  expect((await s.fail("dispatch WORLD-1 --role Review --again")).stdout).toContain(
    "final round cannot advance",
  );
});

test("open rounds and ship questions keep their repo and head when the project gains a repo", async () => {
  // How the World Engine Captain worked before: one line in the file, none in the brief.
  const s = await setup(`Repo: ${ENGINE}`);
  s.world.description = PLAIN;
  await s.implement("WORLD-1", "work");
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  const { token } = await s.review("WORLD-1", s.world.id, ENGINE_HEAD, BASES[ENGINE]!);
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, token));
  const before = [s.store.asksOf(s.captainId), s.round(s.world.id)];
  s.pushed[MONO]!["work"] = ENGINE_HEAD;
  s.write(FILE, BOTH);
  expect((await s.fail(s.pass("WORLD-1", ENGINE_HEAD, token))).stderr).toContain(WRITE);
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, token));
  expect([s.store.asksOf(s.captainId), s.round(s.world.id)]).toEqual(before);
});

test("a repo written with other capitals is the same repo", async () => {
  const s = await setup(`Repo: ${ENGINE}`);
  await s.implement("WORLD-1", "work");
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  const { token } = await s.review("WORLD-1", s.world.id, ENGINE_HEAD, BASES[ENGINE]!);
  const lower = ENGINE.toLowerCase();
  s.write(FILE, `Repo: ${MONO}\nRepo: ${lower}`);
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, token));
  expect(s.store.reviewRound(s.captainId, s.world.id, lower)).toMatchObject({ repo: ENGINE });
  s.pushed[ENGINE]!["work"] = MONO_HEAD;
  await s.ok("tell WORLD-1 --role Review --message recheck");
  expect(s.round(s.world.id)).toMatchObject({ round: 2, currentSha: MONO_HEAD });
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

const DELETED = `bb project ${ENGINE_PROJECT} of WORLD-1 is deleted`;

test("a task of a deleted project is refused with the command that starts it", async () => {
  const s = await setup();
  s.addProject("proj_gone", "gone");
  s.v2.addTeam("GONE", "proj_gone", undefined, 60);
  await s.ok("repo add proj_gone --team GONE");
  s.write("repos/proj_gone.md", BOTH);
  s.deleteProject();
  s.deleteProject("proj_gone", "gone");
  const refused = await s.fail("dispatch WORLD-1 --role Implement --rung 1");
  expect(refused.stdout).toContain(DELETED);
  expect(s.store.threadsOnIssue(s.world.id)).toEqual([]);
  await s.runFix(refused);
  expect(crewSpawns(s.host).at(-1)).toMatchObject({ projectId: ARGUS });
  s.write(FILE, `Repo: ${MONO}`);
  s.host.updateThread(s.store.threadsOnIssue(s.world.id)[0]!.threadId, { archivedAt: 1 });
  expect((await s.fail("dispatch WORLD-1 --role Implement")).stdout).toContain(
    `dispatch again with --repo and the ID of the live bb project that holds the repo now, whose Drive file needs the line "Repo: ${ENGINE}"`,
  );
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

test("only a branch name is taken as one, and other values are printed quoted", async () => {
  const s = await setup();
  s.deleteProject();
  const dispatch = ["dispatch", "WORLD-1", "--role", "Implement"];
  for (const flag of ["--base-branch", "--baseline"]) {
    const { stdout, stderr } = await s.fail([...dispatch, flag, "feat;$(id)"]);
    expect(stdout + stderr).toContain(`${flag} is not a branch name`);
    expect(stdout + stderr).not.toContain("$(id)");
  }
  const { stdout } = await s.fail([...dispatch, "--neutral-attachment", "a;$(id)"]);
  expect(stdout).toContain("--neutral-attachment 'a;$(id)'");
});

test("the command for a standalone Review of a deleted project keeps its branch and baseline", async () => {
  const s = await setup();
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  s.deleteProject();
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  s.pushed[ENGINE]!["parent"] = MONO_HEAD;
  const refused = await s.fail(
    "dispatch WORLD-1 --role Review --base-branch world-work --baseline parent",
  );
  expect(refused.stdout).toContain(DELETED);
  await s.runFix(refused);
  expect(s.round(s.world.id)).toMatchObject({
    bbProjectId: ARGUS,
    repo: ENGINE,
    branch: "world-work",
    currentSha: ENGINE_HEAD,
    baseRef: "parent",
    baseSha: MONO_HEAD,
  });
});

test("Review of work done in a project deleted since starts with the printed command", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "old-work", ENGINE_PROJECT);
  s.deleteProject();
  s.pushed[ENGINE]!["old-work"] = ENGINE_HEAD;
  const refused = await s.fail("dispatch WORLD-1 --role Review");
  expect(refused.stdout).toContain(DELETED);
  await s.runFix(refused);
  expect(s.round(s.world.id)).toMatchObject({ bbProjectId: ARGUS, branch: "old-work" });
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

test("a project bb could not read is not called deleted", async () => {
  const s = await setup();
  s.deleteProject();
  s.host.sdkFailing.add("projects.get");
  const { stdout, stderr } = await s.fail("dispatch WORLD-1 --role Implement");
  expect(stdout + stderr).toContain(`project ${ENGINE_PROJECT}`);
  expect(stdout + stderr).not.toContain("is deleted");
});

test("a round of a project deleted since keeps its repo and head, and ships", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "world-work", ENGINE_PROJECT);
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  const { id, token } = await s.review("WORLD-1", s.world.id, ENGINE_HEAD, BASES[ENGINE]!);
  const saved = s.round(s.world.id)!;
  const again = `dispatch WORLD-1 --role Review --again --repo ${ARGUS} --base-branch world-work`;
  await s.fail(again);
  s.deleteProject();
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, token));
  expect(shipRepos(s)).toMatchObject({ "WORLD-1": { repo: ENGINE, head: ENGINE_HEAD } });
  s.host.updateThread(id, { archivedAt: 1 });
  await s.ok(again);
  const { repo, branch, currentSha, round } = saved;
  expect(s.round(s.world.id)).toMatchObject({
    repo,
    branch,
    currentSha,
    round,
    bbProjectId: ARGUS,
  });
});

test.each([
  ["none", MONO],
  ["none (local)", ENGINE],
])("Remote: %s is refused in a project with several repos, also for %s", async (remote, repo) => {
  const s = await setup();
  await s.implement("WORLD-1", "work");
  s.world.description = `Remote: ${remote}\nRepo: ${repo}`;
  for (const cmd of ["Implement --again", "Review"])
    expect((await s.fail(`dispatch WORLD-1 --repo ${ARGUS} --role ${cmd}`)).stdout).toContain(
      `${FILE} lists several repos, and Remote: none is only for a project with one`,
    );
});

test("a local round does not pass for a repo the project gained since", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "work");
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  const { token } = await s.review("WORLD-1", s.world.id, ENGINE_HEAD, BASES[ENGINE]!);
  const local = `local:${ARGUS}:/argus`;
  s.host.database().prepare("UPDATE review_rounds SET repo=?, target_repo=?").run(local, local);
  const refused = await s.fail(s.pass("WORLD-1", ENGINE_HEAD, token));
  expect(refused.stderr).toContain(`its review round is on ${local}`);
  await s.runFix(refused);
  expect(s.round(s.world.id)).toMatchObject({ round: 2, repo: ENGINE, checkEvidence: [] });
});
