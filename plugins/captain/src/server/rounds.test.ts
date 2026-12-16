import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";
import {
  captainSession,
  expectCliOk,
  makeShipProvider,
  writeDrive,
  SERVER_HOST,
  sentTexts,
} from "../../test/test-host.ts";
const key = "BBPLUGINS-1",
  H1 = "a".repeat(40),
  H2 = "c".repeat(40);
const checks = { checkEvidence: ["Captain ran tests against the reviewed head"] };
const finding = (id: string) => ({ id, severity: "high", blocker: true, detail: "repro " + id });
async function setup(remote = "yes") {
  const live = {
    head: H1,
    base: "b".repeat(40),
    pr: true,
    repo: "org/a",
    pushed: true,
    move: false,
  };
  const s = await captainSession({
    tasks: [{ key, description: "Target branch: main\nRemote: " + remote }],
    shipData: makeShipProvider({
      readBranchHead: async (_, b) => (b === "main" ? live.base : live.pushed ? live.head : null),
      findPullRequestForHead: async () =>
        live.pr
          ? {
              number: 1,
              title: "review",
              url: "https://github.com/" + live.repo + "/pull/1",
              state: "draft",
              baseBranch: "main",
              headSha: live.head,
            }
          : null,
      readCompare: async (...args) => {
        if (live.move) live.head = H2;
        return makeShipProvider().readCompare(...args);
      },
    }),
  });
  const { host, captainId, as, run, dispatch } = s;
  const task = host.tasks.tasks[0]!;
  const branch = "feature";
  writeDrive(
    host,
    captainId,
    "repos/BBPLUGINS.md",
    "Repo: " + (remote === "direct ship" ? "smsunarto/a" : "org/a"),
  );
  if (remote === "none") {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: host.storageRoot, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    git("switch", "-c", branch);
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "feature",
    );
    live.head = git("rev-parse", "HEAD");
    live.pr = live.pushed = false;
    host.projectSources.set(host.server.registry.get(captainId)!.repos[0]!.bbProjectId, [
      { hostId: SERVER_HOST, isDefault: true, path: host.storageRoot },
    ]);
  }
  const impl = await dispatch(key);
  host.updateThread(impl, { environmentBranchName: branch });
  const rev = await dispatch(key, "Review", ["--base-branch", branch, "--baseline", "main"]);
  const store = () => host.server.store;
  const round = () => store().reviewRound(captainId, task.id)!;
  const update = async (data: unknown) =>
    expectCliOk(
      await as([
        "round",
        "update",
        key,
        "--head",
        round().currentSha,
        "--data",
        JSON.stringify(data),
      ]),
    );
  const report = async (id = rev, extra = "", count = 0) => {
    expectCliOk(
      await run(
        ["report", key, "--body", "Final: " + count + " findings at " + live.head + extra],
        id,
      ),
    );
    return store().latestReviewReport(captainId, task.id, id)!.token!;
  };
  const pass = (token: string, ship = false, head = live.head) =>
    as([
      "verdict",
      key,
      "review",
      "passed",
      "--head",
      head,
      "--report",
      token,
      ...(ship ? ["--ship"] : []),
    ]);
  const tell = () => as(["tell", key, "--role", "Review", "--message", "IMPLEMENT CLAIM"]);
  const untouched = async () => {
    await host.reload();
    expect(store().verdictsOf([task.id]).get(task.id) ?? []).toEqual([]);
    expect(store().asksOf(captainId)).toEqual([]);
    expect(task.status).toBe("in_progress");
  };
  return { ...s, task, live, impl, rev, round, update, report, pass, tell, untouched, store };
}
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
  await s.update(checks);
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
  await s.update({ ...checks, findings: [finding("F3")] });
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
  expect(seed).not.toContain("IMPLEMENT CLAIM");
  expect(s.round()).toMatchObject({ round: 2, checkEvidence: [] });
  const token = await s.report();
  await s.update(checks);
  expect((await s.pass(token)).stderr).toContain("F3");
  await s.untouched();
  await s.update({ dispositions: { F3: "fixed" } });
  expectCliOk(await s.pass(token));
  expect(s.round().findings[0]?.blocker).toBe(true);
});
test("final serious regression escalates without auto-looping", async () => {
  const s = await setup();
  await s.update({ findings: [finding("F1")] });
  s.live.head = H2;
  expectCliOk(await s.tell());
  await s.update({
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
test("local commit needs neither PR nor push", async () => {
  const s = await setup("none");
  await s.update(checks);
  const token = await s.report();
  expect((await s.pass(token, true)).stderr).toContain("no ship path");
  await s.untouched();
  expectCliOk(await s.pass(token));
  expect(s.task.status).toBe("in_review");
});
test("ship races refuse before writing, replacement supersedes and exact retry reuses", async () => {
  const s = await setup();
  await s.update(checks);
  const one = await s.report();
  expectCliOk(await s.pass(one, true));
  s.live.head = H2;
  expect((await s.pass(one, true, H1)).exitCode).toBe(1);
  expectCliOk(await s.tell());
  await s.update(checks);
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
  await s.update(checks);
  s.live.move = true;
  expect((await s.pass(await s.report(), true)).exitCode).toBe(1);
  await s.untouched();
});
test("direct ship works on the pushed crew branch without a PR", async () => {
  const s = await setup("direct ship");
  s.live.pr = false;
  await s.update(checks);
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
