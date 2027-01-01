import { setup, key, H1, H2, finding, checks } from "../../test/review-round.ts";
import { expect, test } from "vite-plus/test";
import { expectCliOk } from "../../test/test-host.ts";

test("local commit needs neither PR nor push", async () => {
  const s = await setup("none");
  await s.updateOk(checks);
  const token = await s.report();
  expect((await s.pass(token, true)).stderr).toContain("no ship path");
  await s.untouched();
  expectCliOk(await s.pass(token));
  expect(s.task.status).toBe("in_review");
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
    other = open("BBP-2"),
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
