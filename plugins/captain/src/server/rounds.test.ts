import { localReviewRepo, setup, key, H1, H2, finding, checks } from "../../test/review-round.ts";
import { expect, test } from "vitest";
import {
  captainSession,
  expectCliOk,
  makeShipProvider,
  writeDrive,
  sentTexts,
} from "../../test/test-host.ts";
test("current Review report only, with evidence and a pushed head on the right PR", async () => {
  const s = await setup();
  const other = await s.report(s.impl),
    stale = await s.report(),
    token = await s.report(s.rev, " revised");
  for (const id of [other, stale]) {
    expect((await s.pass(id, true)).stderr).toContain("mismatched report");
    await s.untouched();
  }
  expect((await s.pass(token)).stderr).toContain("check evidence");
  await s.untouched();
  await s.updateOk(checks);
  s.live.pushed = false;
  for (const ship of [true, false])
    expect((await s.pass(token, ship)).stderr).toContain("unpushed");
  await s.untouched();
  s.live.pushed = true;
  s.live.pr = false;
  expect((await s.pass(token)).stderr).toContain("no open PR");
  await s.untouched();
  s.live.pr = true;
  s.live.repo = "org/b";
  expect((await s.pass(token, true)).stderr).toContain("mismatched repo");
  await s.untouched();
  s.live.repo = "org/a";
  expectCliOk(await s.pass(token));
  await s.host.reload();
  expect(s.round().sourceReportToken).toBe(token);
  expect(s.task.status).toBe("in_review");
});
test("base movement requires explicit rescope, retains blockers and regenerates a blind range-diff", async () => {
  const s = await setup();
  const old = await s.report();
  await s.updateOk({ ...checks, findings: [finding("F3")] });
  s.live.base = "d".repeat(40);
  s.live.head = H2;
  const n = sentTexts(s.host, s.rev).length;
  expect((await s.tell()).stderr).toContain("base changed without rescope");
  expect(sentTexts(s.host, s.rev)).toHaveLength(n);
  expect((await s.pass(old)).stderr).toContain("base changed without rescope");
  await s.untouched();
  expectCliOk(await s.as(["round", "rescope", key, "--reason", "target moved"]));
  expectCliOk(await s.tell());
  const seed = sentTexts(s.host, s.rev).at(-1)!;
  for (const v of ["git range-diff", H1, H2, "F3"]) expect(seed).toContain(v);
  expect(seed).toContain('"diff":"git range-diff ');
  expect(seed).toContain(`"fullDiff":"git diff ${s.live.base}...${H2}"`);
  expect(seed).toContain("Use fullDiff only if git range-diff cannot read the prior commits.");
  expect(seed).not.toContain("IMPLEMENT CLAIM");
  expect(s.round()).toMatchObject({ round: 2, checkEvidence: [] });
  const token = await s.report();
  await s.updateOk(checks);
  expect((await s.pass(token)).stderr).toContain("F3");
  await s.untouched();
  await s.updateOk({ dispositions: { F3: "fixed" } });
  expectCliOk(await s.pass(token));
  expect(s.round().findings[0]?.blocker).toBe(true);
});
const retarget = ["round", "rescope", key, "--reason", "parent merged", "--baseline", "main"];
test.each(["standalone", "implement"] as const)(
  "retarget a stacked %s baseline through ship",
  async (source) => {
    const s = await setup("yes", source);
    const priorBase = s.live.parent;
    expect(s.round()).toMatchObject({
      baseRef: "scott/parent-branch",
      baseSha: priorBase,
      standaloneBaseline: source === "implement" ? null : "scott/parent-branch",
    });
    const stale = await s.report();
    await s.updateOk(checks);
    s.live.parent = null;
    s.live.head = H2;
    expectCliOk(await s.as(retarget));
    const saved = s.round();
    expect(saved).toMatchObject({
      round: 2,
      baseRef: "main",
      standaloneBaseline: "main",
      baseSha: s.live.base,
      priorBase,
      priorSha: H1,
      currentSha: H2,
      checkEvidence: [],
    });
    await s.host.reload();
    expectCliOk(await s.as(retarget));
    expect(s.round()).toEqual(saved);
    expectCliOk(await s.tell());
    const seed = sentTexts(s.host, s.rev).at(-1)!;
    expect(seed).toContain(`git range-diff ${priorBase}..${H1} ${s.live.base}..${H2}`);
    expect(seed).toContain(`git diff ${s.live.base}...${H2}`);
    expect(seed).not.toContain("scott/parent-branch");
    expect((await s.pass(stale, true)).stderr).toContain("mismatched report");
    await s.untouched();
    const token = await s.report();
    await s.updateOk(checks);
    expectCliOk(await s.pass(token, true));
    expect(s.round().sourceReportToken).toBe(token);
  },
);

test.each([H1, H2])("unreviewed retarget keeps the full scope through head %s", async (head) => {
  const s = await setup("yes", "implement");
  s.live.base = s.live.parent!;
  s.live.parent = null;
  expectCliOk(await s.as(retarget));
  s.live.head = head;
  expectCliOk(await s.tell());
  expect(s.round()).toMatchObject({ priorSha: null, priorBase: null, currentSha: head });
  const seed = sentTexts(s.host, s.rev).at(-1)!;
  expect(seed).toContain(`"diff":"git diff ${s.live.base}...${head}"`);
  expect(seed).not.toContain('"fullDiff":');
});

test("a pushed head retains the range fallback until Review reports on the new base", async () => {
  const s = await setup("yes", "implement");
  await s.report();
  const priorBase = s.live.parent;
  s.live.parent = null;
  expectCliOk(await s.as(retarget));
  s.live.head = H2;
  expectCliOk(await s.tell());
  const seed = sentTexts(s.host, s.rev).at(-1)!;
  expect(seed).toContain(`"diff":"git range-diff ${priorBase}..${H1} ${s.live.base}..${H2}"`);
  expect(seed).toContain(`"fullDiff":"git diff ${s.live.base}...${H2}"`);
  await s.report();
  s.live.head = "d".repeat(40);
  expectCliOk(await s.tell());
  const next = sentTexts(s.host, s.rev).at(-1)!;
  expect(next).toContain(`"diff":"git diff ${H2}..${s.live.head}"`);
  expect(next).not.toContain('"fullDiff":');
});

test("retarget refuses unsafe, conflicting and unapproved final baselines without writes", async () => {
  const s = await setup();
  const before = s.round();
  for (const bad of ["", "../bad", "-bad"]) {
    expect((await s.as([...retarget.slice(0, -1), bad])).stderr).toContain(
      "invalid review baseline",
    );
  }
  expect((await s.as([...retarget.slice(0, -1), "release"])).stderr).toContain("Target branch:");
  expect(s.round()).toEqual(before);
  const stacked = await setup("yes", "implement");
  await stacked.updateOk({ finalRound: true });
  const final = stacked.round();
  expect((await stacked.as(retarget)).stderr).toContain("final round cannot advance");
  expect(stacked.round()).toEqual(final);
});

test("local rescope counts a new ref at the same SHA after deleting the parent", async () => {
  const s = await localSession();
  s.git("branch", "parent", s.base);
  await s.dispatch(key, "Review", ["--base-branch", "feature", "--baseline", "parent"]);
  s.git("branch", "-D", "parent");
  expectCliOk(await s.as(retarget));
  expect(s.round()).toMatchObject({
    round: 2,
    baseRef: "main",
    standaloneBaseline: "main",
    baseSha: s.base,
    currentSha: s.head,
    priorBase: null,
    priorSha: null,
  });
});

test("final serious regression escalates without auto-looping", async () => {
  const s = await setup();
  await s.updateOk({ findings: [finding("F1")] });
  s.live.head = H2;
  expectCliOk(await s.tell());
  await s.updateOk({
    ...checks,
    finalRound: true,
    findings: [finding("F2")],
    dispositions: { F1: "fixed" },
  });
  expect((await s.pass(await s.report(s.rev, " F1 fixed, serious F2", 1))).stderr).toContain(
    "bb captain ask",
  );
  await s.untouched();
  s.live.head = H1;
  expect((await s.tell()).stderr).toContain("bb captain ask");
  expect(s.round().round).toBe(2);
});
async function localSession() {
  const s = await captainSession({ tasks: [{ key, description: "Remote: none" }] });
  const repo = localReviewRepo(s);
  repo.git("update-ref", "refs/remotes/origin/main", repo.base);
  repo.git("update-ref", "refs/remotes/main", repo.head);
  repo.git("tag", "release", repo.base);
  const projectId = s.host.server.registry.get(s.captainId)!.repos[0]!.bbProjectId;
  s.host.projectBranches.set(projectId, "origin/main");
  const round = () => s.host.server.store.reviewRound(s.captainId, s.host.tasks.tasks[0]!.id);
  return { ...s, ...repo, round };
}

test("local Review follows the remote-tracking project default on dispatch and rescope", async () => {
  const s = await localSession();
  await s.dispatch(key, "Review", ["--base-branch", "feature"]);
  expect(s.round()).toMatchObject({ baseRef: "origin/main", baseSha: s.base, currentSha: s.head });
  s.git("update-ref", "refs/remotes/origin/main", s.head);
  expectCliOk(await s.as(["round", "rescope", key, "--reason", "default advanced"]));
  expect(s.round()).toMatchObject({ baseRef: "origin/main", baseSha: s.head });
});

test.each([
  "origin/main",
  "refs/remotes/origin/main",
  "main",
  "refs/heads/main",
  "refs/tags/release",
  "SHA",
])("local Review pins explicit baseline %s", async (name) => {
  const s = await localSession();
  const baseRef = name === "SHA" ? s.base : name;
  await s.dispatch(key, "Review", ["--base-branch", "feature", "--baseline", baseRef]);
  expect(s.round()).toMatchObject({ baseRef, baseSha: s.base, currentSha: s.head });
});

test("missing local refs refuse without creating a round and allow retry", async () => {
  const s = await localSession();
  const args = ["--base-branch", "origin/main", "--baseline", "missing"];
  for (const ref of ["missing", "origin/main"]) {
    const result = await s.as(["dispatch", key, "--role", "Review", ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("missing or unpushed " + ref);
    expect(result.stdout).not.toContain("git rev-parse");
    expect(s.round()).toBeFalsy();
    s.git("branch", ref, s.base);
  }
  await s.dispatch(key, "Review", args);
  expect(s.round()?.baseSha).toBe(s.base);
});

test("local commit needs neither PR nor push", async () => {
  const s = await setup("none");
  await s.updateOk(checks);
  const token = await s.report();
  expect((await s.pass(token, true)).stderr).toContain("no ship path");
  await s.untouched();
  expectCliOk(await s.pass(token));
  expect(s.task.status).toBe("in_review");
});
test("a local pass promotes once when the reviewed commits reach a draft PR", async () => {
  const s = await setup("none");
  await s.updateOk(checks);
  const token = await s.report();
  expectCliOk(await s.pass(token));
  const local = s.round();
  s.live.pushed = s.live.pr = true;
  s.task.description = "Target branch: main\nRemote: yes";
  expectCliOk(await s.pass(token, true));
  await s.host.reload();
  expect(s.round()).toEqual({
    ...local,
    repo: "org/a",
    targetRepo: "org/a",
    version: local.version + 1,
    updatedAt: expect.any(Number),
  });
  expectCliOk(await s.pass(token, true));
  expect(s.store().asksOf(s.captainId)).toHaveLength(1);
  expect(s.store().ask("a1")?.head).toBe(local.currentSha);
  writeDrive(s.host, s.captainId, "repos/BBPLUGINS.md", "Repo: org/b");
  s.live.repo = "org/b";
  expect((await s.pass(token, true)).stderr).toContain("mismatched repo");
});

test("promotion refuses checkout, branch, base and PR mismatches without consuming the report", async () => {
  const s = await setup("none");
  await s.updateOk(checks);
  const token = await s.report();
  const local = s.round();
  s.task.description = "Target branch: main\nRemote: yes";
  s.live.pushed = s.live.pr = true;
  const published = { ...s.live };
  for (const change of [
    { pushed: false },
    { head: H2 },
    { base: H2 },
    { prHead: H2 },
    { repo: "org/b" },
    { pr: false },
    { move: true },
  ]) {
    Object.assign(s.live, published, change);
    expect((await s.pass(token, true, local.currentSha)).exitCode).toBe(1);
    await s.untouched();
    expect(s.round()).toEqual(local);
  }
  Object.assign(s.live, published);
  const sources = [...s.host.projectSources.values()][0]!;
  const original = sources[0]!;
  sources[0] = { ...original, path: original.path + "/other" };
  expect((await s.pass(token, true)).stderr).toContain("mismatched repo");
  await s.untouched();
  expect(s.round()).toEqual(local);
  sources[0] = original;
  expectCliOk(await s.pass(token, true));
});
test("ship races refuse before writing, replacement supersedes and exact retry reuses", async () => {
  const s = await setup();
  await s.updateOk(checks);
  const one = await s.report();
  expectCliOk(await s.pass(one, true));
  s.live.head = H2;
  expect((await s.pass(one, true, H1)).exitCode).toBe(1);
  expectCliOk(await s.tell());
  await s.updateOk(checks);
  const two = await s.report();
  expectCliOk(await s.pass(two, true));
  await s.host.reload();
  expectCliOk(await s.pass(two, true));
  expect(s.store().asksOf(s.captainId)).toHaveLength(2);
  expect(s.store().ask("a1")?.answer).toContain("Superseded");
  expect(s.store().ask("a2")?.head).toBe(H2);
});
test("move during capture leaves no verdict or ship ask", async () => {
  const s = await setup();
  await s.updateOk(checks);
  s.live.move = true;
  expect((await s.pass(await s.report(), true)).exitCode).toBe(1);
  await s.untouched();
});
test("direct ship works on the pushed crew branch without a PR", async () => {
  const s = await setup("direct ship");
  s.live.pr = false;
  await s.updateOk(checks);
  expectCliOk(await s.pass(await s.report(), true));
});
test("no-code closure and justified skip remain separate", async () => {
  const s = await captainSession({ tasks: [key, "BBPLUGINS-2"] });
  expectCliOk(await s.as(["task", "status", key, "done"]));
  const skip = ["verdict", "BBPLUGINS-2", "review", "skipped"];
  expect((await s.as(skip)).exitCode).toBe(1);
  expectCliOk(await s.as([...skip, "--reason", "docs"]));
  expect(s.host.server.store.asksOf(s.captainId)).toHaveLength(0);
});

test("standalone Review persists its explicit target and requires a current report after a same-head recheck", async () => {
  const s = await captainSession({ tasks: [key] });
  writeDrive(s.host, s.captainId, "repos/BBPLUGINS.md", "Repo: org/a");
  const id = await s.dispatch(key, "Review", ["--base-branch", "topic", "--baseline", "main"]);
  const task = s.host.tasks.tasks[0]!;
  const store = s.host.server.store;
  const round = () => store.reviewRound(s.captainId, task.id)!;
  expect(round()).toMatchObject({
    standaloneBaseline: "main",
    currentSha: H1,
    reviewerThreadId: id,
  });
  expectCliOk(await s.run(["report", key, "--body", "Final: 0 findings at " + H1], id));
  const token = store.latestReviewReport(s.captainId, task.id, id)!.token!;
  const tell = ["tell", key, "--role", "Review", "--message", "recheck", "--final"];
  expectCliOk(await s.as(tell));
  expectCliOk(await s.as(tell));
  expect(round()).toMatchObject({ round: 2, finalRound: true });
  expect(
    (await s.as(["verdict", key, "review", "passed", "--head", H1, "--report", token])).stderr,
  ).toContain("mismatched report");
  expect(store.asksOf(s.captainId)).toEqual([]);
});
test("a missing round cannot pass and a skipped ship must still match the PR", async () => {
  const s = await captainSession({
    tasks: [key],
    shipData: makeShipProvider({
      findPullRequestForHead: async () => ({
        number: 1,
        title: "docs",
        url: "https://github.com/org/a/pull/1",
        headSha: H2,
        baseBranch: "main",
        state: "draft",
      }),
    }),
  });
  writeDrive(s.host, s.captainId, "repos/BBPLUGINS.md", "Repo: org/a");
  expect((await s.as(["verdict", key, "review", "passed", "--head", H1])).stderr).toContain(
    "missing review round",
  );
  expect(
    (await s.as(["verdict", key, "review", "skipped", "--reason", "docs", "--head", H1, "--ship"]))
      .stderr,
  ).toContain("moved ship head");
  expect(s.host.server.store.asksOf(s.captainId)).toEqual([]);
});

test("review findings cannot be omitted and only the Captain can record dispositions", async () => {
  const s = await setup();
  const token = await s.report(s.rev, " F1 retry loses writes", 1);
  const verdict = ["verdict", key, "review", "findings", "--head", H1, "--report", token];
  expect((await s.as(verdict)).stderr).toContain("record all");
  const data = [
    "round",
    "update",
    key,
    "--head",
    H1,
    "--data",
    JSON.stringify({ findings: [finding("F1")] }),
  ];
  expect((await s.run(data, s.rev)).exitCode).toBe(1);
  await s.untouched();
  expect(s.round().findings).toHaveLength(0);
  expectCliOk(await s.as(data));
  expectCliOk(await s.as(verdict));
  await s.host.reload();
  expect(s.round().sourceReportToken).toBe(token);
  expect(s.task.status).toBe("in_progress");
  expect(s.store().asksOf(s.captainId)).toEqual([]);
});

test("only a fresh user decision reopens final Review on the original task", async () => {
  const s = await setup();
  await s.updateOk({ ...checks, finalRound: true, findings: [finding("F1")] });
  const old = await s.report(s.rev, " serious F1", 1);
  const before = s.round();
  const rescope = ["round", "rescope", key, "--reason", "fix F1"];
  const reopen = (id: string) => s.as([...rescope, "--after-ask", id]);
  const again = ["dispatch", key, "--role", "Review", "--again"];
  expect((await s.as(again)).stdout).toContain("final round cannot advance");
  expect((await s.as(rescope)).stderr).toContain("final round cannot advance");
  s.live.head = H2;
  for (const result of [await s.as(rescope), await s.tell(), await s.as(again)]) {
    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain("final round cannot advance");
  }
  const store = s.store();
  const at = before.updatedAt + 1;
  s.host.setNow(at);
  function open(taskKey = key, captainId = s.captainId) {
    return store.openAsk({
      captainId,
      taskKey,
      issueId: taskKey === key ? s.task.id : "other",
      kind: "decision",
      text: "Reopen?",
      detail: "Fix F1 and review again",
      options: ["Fix & check", "Hold"],
      askedAt: before.updatedAt,
    }).id;
  }
  const pending = open(),
    dismissed = open(),
    agent = open(),
    stale = open(),
    hold = open(),
    other = open("BBPLUGINS-2"),
    foreign = open(key, "other-captain");
  store.dismissAsk(dismissed, at);
  store.answerAsk(agent, "Fix & check", "captain", at);
  store.answerAsk(stale, "Fix & check", "user", before.updatedAt);
  store.answerAsk(hold, "Hold", "user", at);
  for (const id of [other, foreign]) store.answerAsk(id, "Fix & check", "user", at);
  for (const id of ["a999", pending, dismissed, agent, stale, hold, other, foreign]) {
    expect((await reopen(id)).stderr, id).toContain("invalid final round approval");
    expect(s.round()).toEqual(before);
  }
  store.answerAsk(pending, "Fix & check", "user", at);
  s.live.base = "d".repeat(40);
  expectCliOk(await reopen(pending));
  await s.host.reload();
  const next = s.round();
  expect(next).toMatchObject({
    round: 2,
    finalRound: false,
    currentSha: H2,
    baseSha: s.live.base,
    rescopeReason: "After " + pending + ": fix F1",
    checkEvidence: [],
    findings: before.findings,
  });
  expect((await reopen(pending)).exitCode).toBe(1);
  expect(s.round()).toEqual(next);
  expectCliOk(await s.tell());
  expect((await s.pass(old, true)).stderr).toContain("mismatched report");
  await s.updateOk({ ...checks, dispositions: { F1: "fixed" } });
  expectCliOk(await s.pass(await s.report(), true));
  expect(s.store().asksOf(s.captainId)).toContainEqual(
    expect.objectContaining({ kind: "ship", head: H2, taskKey: key }),
  );
});

test("an approved same-head recheck requires a new report and cannot reuse approval", async () => {
  const s = await setup();
  await s.updateOk({ ...checks, finalRound: true });
  const old = await s.report();
  s.host.setNow(s.round().updatedAt + 1);
  expectCliOk(
    await s.as([
      "ask",
      "Fix and review again?",
      "--task",
      key,
      "--kind",
      "decision",
      "--option",
      "Fix & check",
      "--option",
      "Hold",
      "--detail",
      "Review found a regression.",
    ]),
  );
  const id = s.store().asksOf(s.captainId)[0]!.id;
  s.store().answerAsk(id, "Fix & check", "user", s.host.now());
  const args = ["round", "rescope", key, "--after-ask", id];
  expect((await s.as(args)).stderr).toContain("missing rescope reason");
  const retry = () => s.as([...args, "--reason", "recheck"]);
  expectCliOk(await retry());
  expect(s.round()).toMatchObject({ round: 2, finalRound: false, checkEvidence: [] });
  expect((await s.pass(old)).stderr).toContain("mismatched report");
  await s.updateOk({ finalRound: true });
  expect((await retry()).stderr).toContain("invalid final round approval");
  expect(s.round()).toMatchObject({ round: 2, finalRound: true });
});
