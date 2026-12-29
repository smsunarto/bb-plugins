import { expect, test } from "vitest";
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
import { repoOfRemote } from "./ship-data.ts";

/** Argus: one bb project whose main folder is the monorepo and which also holds the engine. */
const ARGUS = "proj_argus";
const ENGINE_PROJECT = "proj_engine_deleted";
const MONO = "Argus-Labs/monorepo";
const ENGINE = "Argus-Labs/world-engine";
const FILE = `repos/${ARGUS}.md`;
const BOTH = `Repo: ${MONO}\nRepo: ${ENGINE}`;
const BASES: Record<string, string> = { [MONO]: "b".repeat(40), [ENGINE]: "e".repeat(40) };
const MONO_HEAD = "1".repeat(40);
const ENGINE_HEAD = "2".repeat(40);

async function setup(policy = BOTH) {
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
  const description = "Target branch: main\nRemote: yes";
  const mono = Object.assign(v2.tasks[0]!, {
    key: "MONO-1",
    description: `${description}\nRepo: ${MONO}`,
  });
  const world = Object.assign(makeTask(20), {
    key: "WORLD-1",
    description: `${description}\nRepo: ${ENGINE}`,
    organizationId: engine.organizationId,
    teamId: engine.teamId,
  });
  v2.tasks = [mono, world];
  /** What is pushed: branch heads by repo. */
  const pushed: Record<string, Record<string, string>> = { [MONO]: {}, [ENGINE]: {} };
  const headIn = (repo: string, head: string) => Object.values(pushed[repo]!).includes(head);
  const pr = (repo: string, head: string) => ({
    number: repo === MONO ? 11 : 22,
    title: "change",
    url: `https://github.com/${repo}/pull/${repo === MONO ? 11 : 22}`,
    state: "open" as const,
    baseBranch: "main",
    headSha: head,
  });
  const s = await v2Session({
    v2,
    shipData: makeShipProvider({
      readBranchHead: async (repo, branch) => {
        return branch === "main" ? BASES[repo]! : (pushed[repo]![branch] ?? null);
      },
      hasCommit: async (repo, head) => headIn(repo, head),
      findPullRequestForHead: async (repo, head) => (headIn(repo, head) ? pr(repo, head) : null),
      readPullRequest: async (repo, number) =>
        number === pr(repo, "").number ? pr(repo, Object.values(pushed[repo]!)[0]!) : null,
      readCompare: async (_repo, _base, head) => makeCompare(head),
    }),
  });
  const { host, captainId } = s;
  const addProject = (id: string, name: string) =>
    host.createdProjects.set(`${host.storageRoot}/${name}`, { id, name, hostId: SERVER_HOST });
  addProject(ARGUS, "argus");
  addProject(ENGINE_PROJECT, "world-engine");
  host.projectRemotes.set(ARGUS, `https://github.com/${MONO}`);
  await s.ok("repo remove MONO");
  await s.ok(`repo add ${ARGUS} --team MONO`);
  await s.ok(`repo add ${ENGINE_PROJECT} --team WORLD`);
  host.deletedProjects.add(ENGINE_PROJECT);
  host.createdProjects.delete(`${host.storageRoot}/world-engine`);
  const write = (file: string, body: string) => writeDrive(host, captainId, file, body);
  write("repos/MONO.md", `Repo: ${MONO}`);
  write("repos/WORLD.md", `Repo: ${ENGINE}`);
  if (policy) write(FILE, policy);
  const implement = async (key: string, branch: string) => {
    const id = await s.dispatch(key, "Implement", ["--repo", ARGUS]);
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
  const pass = (key: string, head: string, token: string) => [
    "verdict",
    key,
    "review",
    "passed",
    "--head",
    head,
    "--report",
    token,
    "--ship",
  ];
  const skip = (key: string, head: string) => [
    "verdict",
    key,
    "review",
    "skipped",
    "--reason",
    "docs",
    "--ship",
    "--head",
    head,
  ];
  return { ...s, mono, world, pushed, write, implement, review, round, pass, skip };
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
    baseSha: BASES[ENGINE],
    currentSha: ENGINE_HEAD,
  });
  expect(s.round(s.mono.id)).toMatchObject({
    bbProjectId: ARGUS,
    repo: MONO,
    baseSha: BASES[MONO],
    currentSha: MONO_HEAD,
  });
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, world.token));
  await s.ok(s.pass("MONO-1", MONO_HEAD, mono.token));
  expect(shipRepos(s)).toEqual({
    "MONO-1": { repo: MONO, head: MONO_HEAD, targetBranch: "main" },
    "WORLD-1": { repo: ENGINE, head: ENGINE_HEAD, targetBranch: "main" },
  });
  const ask = s.store.asksOf(s.captainId).find((each) => each.taskKey === "WORLD-1")!;
  expect((await s.ok(`ask show ${ask.id} --json`)).stdout).toContain(`"shipRepo":"${ENGINE}"`);
});

test("Review of another repo than the main one starts on the main repo's default branch", async () => {
  const s = await setup();
  await s.implement("MONO-1", "mono-work");
  await s.implement("WORLD-1", "world-work");
  s.pushed[MONO]!["mono-work"] = MONO_HEAD;
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  const spawned = async (key: string) => {
    await s.dispatch(key, "Review");
    return crewSpawns(s.host).at(-1);
  };
  expect(await spawned("WORLD-1")).toMatchObject({
    environment: { workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } },
  });
  expect(await spawned("MONO-1")).toMatchObject({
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

const PLAIN = "Target branch: main\nRemote: yes";
/** A task whose branch and commit are in the monorepo alone, though it belongs to the engine. */
async function strayWork(brief: string, policy = BOTH) {
  const s = await setup(policy);
  s.world.description = brief;
  await s.implement("WORLD-1", "work");
  s.pushed[MONO]!["work"] = MONO_HEAD;
  const refused = async (text: string) => {
    const review = await s.fail("dispatch WORLD-1 --role Review");
    const skip = await s.fail(s.skip("WORLD-1", MONO_HEAD));
    for (const { stdout, stderr } of [review, skip]) expect(stdout + stderr).toContain(text);
    expect(s.round(s.world.id)).toBeNull();
    expect(s.store.asksOf(s.captainId)).toEqual([]);
  };
  return { ...s, refused };
}

test("a branch and commit in one listed repo do not choose it: the brief must name the repo", async () => {
  const s = await strayWork(PLAIN);
  await s.refused(`${FILE} lists several repos, and WORLD-1's brief names none`);
  await s.refused(`write one "Repo: <owner>/<repo>" line in WORLD-1's brief`);
  // Named, the task goes to its own repo, which does not have the branch yet.
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  expect((await s.fail("dispatch WORLD-1 --role Review")).stdout).toContain(
    `missing or unpushed work on ${ENGINE}`,
  );
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.dispatch("WORLD-1", "Review");
  expect(s.round(s.world.id)).toMatchObject({ repo: ENGINE, currentSha: ENGINE_HEAD });
  // The round remembers it from then on.
  s.world.description = PLAIN;
  await s.ok("round rescope WORLD-1 --reason again");
  expect(s.round(s.world.id)).toMatchObject({ repo: ENGINE });
});

test.each([
  ["a repo the file does not list", "Repo: Argus-Labs/other", "names Argus-Labs/other, which"],
  ["two repos", BOTH, "brief names 2 repos"],
  ["backticks", `Repo: \`${ENGINE}\``, "cannot read"],
  ["a list mark", `- Repo: ${ENGINE}`, "cannot read"],
  ["bold", `**Repo:** ${ENGINE}`, "cannot read"],
  ["a URL", `Repo: https://github.com/${ENGINE}`, "cannot read"],
  ["text after it", `Repo: ${ENGINE} (its cli folder)`, "cannot read"],
])(
  "a brief's Repo: line with %s is refused, also when one repo is listed",
  async (_, line, text) => {
    await (await strayWork(`${PLAIN}\n${line}`)).refused(text);
    await (await strayWork(`${PLAIN}\n${line}`, `Repo: ${MONO}`)).refused(text);
  },
);

test.each([
  ["fenced code", `\`\`\`\nRepo: ${MONO}\n\`\`\``],
  ["indented code", `Example:\n\n    Repo: ${MONO}`],
  ["a pre block", `<pre>\nRepo: ${MONO}\n</pre>`],
  ["an HTML comment", `<!--\nRepo: ${MONO}\n-->`],
  ["a quote", `> Repo: ${MONO}`],
])("a Repo: line in %s of a brief names no repo", async (_, block) => {
  const s = await strayWork(`${PLAIN}\n\n${block}`);
  await s.refused("brief names none");
});

test.each([`- Repo: ${ENGINE}`, `Repo: \`${ENGINE}\``, `Repo: https://github.com/${ENGINE}`])(
  "the project's file with a line it cannot read, %s, does not count as one repo",
  async (line) => {
    await (await strayWork(PLAIN, `Repo: ${MONO}\n${line}`)).refused(`cannot read "${line}"`);
  },
);

test("a round's repo that the file no longer lists is refused, not replaced", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "work");
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.dispatch("WORLD-1", "Review");
  s.world.description = PLAIN;
  s.pushed[MONO]!["work"] = ENGINE_HEAD;
  for (const file of [`Repo: ${MONO}\nRepo: Argus-Labs/other`, `Repo: ${MONO}`]) {
    s.write(FILE, file);
    const { stderr } = await s.fail(s.skip("WORLD-1", ENGINE_HEAD));
    expect(stderr).toContain(`review round is on ${ENGINE}, which ${FILE} does not list`);
  }
  expect(s.store.asksOf(s.captainId)).toEqual([]);
});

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

test("a round on the wrong repo moves with round rescope to the one the brief names", async () => {
  const s = await setup();
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  await s.implement("WORLD-1", "work");
  s.pushed[MONO]!["work"] = MONO_HEAD;
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  const { token } = await s.review("WORLD-1", s.world.id, MONO_HEAD, BASES[MONO]!);
  await s.ok(s.pass("WORLD-1", MONO_HEAD, token));
  s.world.description = `${PLAIN}\nRepo: ${ENGINE}`;
  const { stderr } = await s.fail(s.pass("WORLD-1", MONO_HEAD, token));
  expect(stderr).toContain(`brief names ${ENGINE}, but its review round is on ${MONO}`);
  expect(stderr).toContain('run bb captain round rescope WORLD-1 --reason "<why>"');
  await s.ok("round rescope WORLD-1 --reason wrong-repo");
  expect(s.round(s.world.id)).toMatchObject({
    round: 2,
    repo: ENGINE,
    targetRepo: ENGINE,
    baseSha: BASES[ENGINE],
    currentSha: ENGINE_HEAD,
    priorSha: null,
    checkEvidence: [],
    sourceReportToken: null,
  });
  // The question on the old repo grants nothing any more.
  expect(s.store.asksOf(s.captainId)).toMatchObject([{ answer: "Superseded" }]);
  await s.ok("tell WORLD-1 --role Review --message recheck");
  expect(s.round(s.world.id)).toMatchObject({ round: 2, repo: ENGINE });
});

test("a final round does not move to another repo without the user", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "work");
  s.pushed[MONO]!["work"] = ENGINE_HEAD;
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  await s.dispatch("WORLD-1", "Review");
  s.host.database().exec("UPDATE review_rounds SET final_round=1");
  s.world.description = `${PLAIN}\nRepo: ${MONO}`;
  const { stderr } = await s.fail("round rescope WORLD-1 --reason move");
  expect(stderr).toContain("final round cannot advance: the repo changed");
  expect(s.round(s.world.id)).toMatchObject({ repo: ENGINE });
});

test("open rounds and ship questions keep their repo and head when the project gains a repo", async () => {
  // How the World Engine Captain worked before: one line in the file, none in the brief.
  const s = await setup(`Repo: ${ENGINE}`);
  s.world.description = PLAIN;
  await s.implement("WORLD-1", "work");
  s.pushed[ENGINE]!["work"] = ENGINE_HEAD;
  const { token } = await s.review("WORLD-1", s.world.id, ENGINE_HEAD, BASES[ENGINE]!);
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, token));
  const before = s.store.asksOf(s.captainId);
  s.pushed[MONO]!["work"] = ENGINE_HEAD;
  s.write(FILE, BOTH);
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, token));
  expect(s.store.asksOf(s.captainId)).toEqual(before);
  expect(s.round(s.world.id)).toMatchObject({ repo: ENGINE, currentSha: ENGINE_HEAD });
});

test("a Captain with only the new project takes on a team bound to a deleted one", async () => {
  const s = await setup();
  const other = await newCaptain(s.host, ["--name", "Argus", "--repo", ARGUS]);
  const run = (cmd: string) => s.run(cmd.split(" "), other);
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
  const start = await run("dispatch WORLD-1 --role Implement");
  expect(start.stdout).toContain(`bb project ${ENGINE_PROJECT} of WORLD-1 is deleted`);
  writeDrive(s.host, other, FILE, BOTH);
  const named = await run("dispatch WORLD-1 --role Implement");
  const fix = `dispatch WORLD-1 --role Implement --repo ${ARGUS}`;
  expect(named.stdout).toContain(`fix: bb captain ${fix}`);
  expect(await run(fix)).toMatchObject({ exitCode: 0 });
});

test("a task of a deleted project is refused with the command that starts it", async () => {
  const s = await setup();
  const { stdout } = await s.fail("dispatch WORLD-1 --role Implement");
  expect(stdout).toContain(`bb project ${ENGINE_PROJECT} of WORLD-1 is deleted`);
  const command = `dispatch WORLD-1 --role Implement --repo ${ARGUS}`;
  expect(stdout).toContain(`fix: bb captain ${command}`);
  expect(s.store.threadsOnIssue(s.world.id)).toEqual([]);
  await s.ok(command);
  s.write(FILE, `Repo: ${MONO}`);
  expect((await s.fail("dispatch WORLD-1 --role Implement --again")).stdout).toContain(
    "--repo <project>, with the project from bb captain repo list",
  );
});

test("a project bb could not read is not called deleted", async () => {
  const s = await setup();
  s.host.sdkFailing.add("projects.get");
  const { stdout } = await s.fail("dispatch WORLD-1 --role Implement");
  expect(stdout).not.toContain("is deleted");
});

test("a round saved in a project deleted since moves with its repo and head", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "world-work");
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  const reviewer = await s.dispatch("WORLD-1", "Review");
  const saved = s.round(s.world.id)!;
  const move = (id: string) =>
    s.host.database().prepare("UPDATE review_rounds SET bb_project_id=?").run(id);
  s.host.updateThread(reviewer, { archivedAt: 1 });
  move("proj_plugins");
  expect((await s.fail("dispatch WORLD-1 --role Review --again")).stdout).toContain(
    "mismatched review checkout project",
  );
  move(ENGINE_PROJECT);
  await s.ok("dispatch WORLD-1 --role Review --again");
  const { repo, branch, currentSha, round } = saved;
  expect(s.round(s.world.id)).toMatchObject({
    repo,
    branch,
    currentSha,
    round,
    bbProjectId: ARGUS,
  });
});

test("a round still saved under the deleted project keeps its repo and ships", async () => {
  const s = await setup();
  await s.implement("WORLD-1", "world-work");
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  const { token } = await s.review("WORLD-1", s.world.id, ENGINE_HEAD, BASES[ENGINE]!);
  s.host.database().prepare("UPDATE review_rounds SET bb_project_id=?").run(ENGINE_PROJECT);
  await s.ok(s.pass("WORLD-1", ENGINE_HEAD, token));
  expect(shipRepos(s)).toMatchObject({ "WORLD-1": { repo: ENGINE, head: ENGINE_HEAD } });
});

test("crew of a deleted project does not make the task's project unclear", async () => {
  const s = await setup();
  const old = await s.implement("WORLD-1", "old-work");
  s.host
    .database()
    .prepare("UPDATE issue_threads SET bb_project_id=? WHERE thread_id=?")
    .run(ENGINE_PROJECT, old);
  await s.dispatch("WORLD-1", "Implement", ["--again", "--repo", ARGUS]);
  s.pushed[ENGINE]!["world-work"] = ENGINE_HEAD;
  await s.ok(s.skip("WORLD-1", ENGINE_HEAD));
  expect(shipRepos(s)).toMatchObject({ "WORLD-1": { repo: ENGINE } });
});

test("Remote: none reviews only the main repo of a project with several", async () => {
  const s = await setup();
  s.world.description = `Target branch: main\nRemote: none\nRepo: ${ENGINE}`;
  await s.implement("WORLD-1", "work");
  const { stdout } = await s.fail("dispatch WORLD-1 --role Review");
  expect(stdout).toContain(
    `Remote: none reviews only the project's main folder, which is ${MONO}, not ${ENGINE}`,
  );
  expect(s.round(s.world.id)).toBeNull();
});

test.each([
  ["https://github.com/Argus-Labs/monorepo", MONO],
  ["https://github.com/Argus-Labs/monorepo.git", MONO],
  ["git@github.com:Argus-Labs/monorepo.git", MONO],
  ["https://gitlab.com/Argus-Labs/monorepo", null],
  [null, null],
])("the repo of remote %s", (url, repo) => {
  expect(repoOfRemote(url)).toBe(repo);
});
