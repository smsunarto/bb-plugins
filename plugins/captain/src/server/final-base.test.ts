import { expect, test } from "vitest";
import { checks, finding, H1, H2, key, setup } from "../../test/review-round.ts";
import { deferred, expectCliOk, sentTexts } from "../../test/test-host.ts";
import { recoverReviewer } from "./rounds.ts";

const B1 = "b".repeat(40);
const B2 = "d".repeat(40);
const B3 = "f".repeat(40);
const rescope = ["round", "rescope", key, "--reason", "main moved"];
const cannotAdvance = "final round cannot advance";

const quiet = {
  activeBackgroundAgentCount: 0,
  activeBackgroundCommandCount: 0,
  activePlanModeCount: 0,
  activeWorkflowCount: 0,
};

async function finalRound(remote?: string) {
  const s = await setup(remote);
  await s.updateOk({ ...checks, finalRound: true });
  return s;
}

test("a final round follows a base that moved forward, twice, and needs a new report each time", async () => {
  const s = await finalRound();
  const old = await s.report();
  s.live.base = B2;
  const refused = await s.pass(old, true);
  expect(refused.stderr).toContain("base changed without rescope");
  expect(refused.stderr).toContain("bb captain round rescope " + key + " --reason <why>");
  await s.untouched();

  expectCliOk(await s.as(rescope));
  expect(s.live.baseMoves).toEqual([{ from: B1, to: B2, head: H1 }]);
  const moved = s.round();
  expect(moved).toMatchObject({
    round: 2,
    finalRound: true,
    baseSha: B2,
    currentSha: H1,
    priorBase: B1,
    priorSha: H1,
    checkEvidence: [],
    sourceReportToken: null,
  });
  // A retry changes nothing.
  expectCliOk(await s.as(rescope));
  expect(s.round()).toEqual(moved);

  await s.updateOk(checks);
  expect((await s.pass(old, true)).stderr).toContain("mismatched report");
  expectCliOk(await s.tell());
  const seed = sentTexts(s.host, s.rev).at(-1)!;
  expect(seed).toContain(`"baseDiff":"git diff ${B1}..${B2}"`);
  expect(seed).toContain(`"reportLine":"Final: <N> findings at ${H1} on ${B2}"`);
  expect(seed).toContain('"finalRound":true');
  expect((await s.pass(old, true)).stderr).toContain("mismatched report");
  await s.untouched();

  const second = await s.report();
  s.live.base = B3;
  expect((await s.pass(second, true)).stderr).toContain("base changed without rescope");
  expect((await s.tell()).stderr).toContain("bb captain round rescope " + key);
  expectCliOk(await s.as(rescope));
  expect(s.live.baseMoves.at(-1)).toEqual({ from: B2, to: B3, head: H1 });
  expectCliOk(await s.tell());
  const third = await s.report();
  expect((await s.pass(third, true)).stderr).toContain("missing Captain check evidence");
  await s.untouched();
  await s.updateOk(checks);
  expectCliOk(await s.pass(third, true));
  expect(s.round()).toMatchObject({ round: 3, finalRound: true, baseSha: B3 });
});

test("a report about the old base never counts for the new one, whenever it lands", async () => {
  const s = await finalRound();
  await s.report();
  s.live.base = B2;
  expectCliOk(await s.as(rescope));
  await s.updateOk(checks);
  const stale = "does not name head " + H1 + " on base " + B2;
  const before = await s.report(s.rev, " before", 0, B1);
  expect((await s.pass(before, true)).stderr).toContain(stale);

  // While tell is sending.
  const sending = deferred();
  const release = deferred();
  let holds = 1;
  Object.defineProperty(s.host.threadHolds, "send", {
    configurable: true,
    get() {
      // Only the tell waits. The report posted meanwhile sends its own wake.
      if (holds-- <= 0) return undefined;
      sending.resolve();
      return release.promise;
    },
  });
  const told = s.tell();
  await sending.promise;
  const during = await s.report(s.rev, " during", 0, B1);
  release.resolve();
  expectCliOk(await told);
  const refused = await s.pass(during, true);
  expect(refused.stderr).toContain(stale);
  expect(refused.stderr).toContain("bb captain tell " + key + " --role Review --message recheck");

  const after = await s.report(s.rev, " after", 0, B1);
  expect((await s.pass(after, true)).stderr).toContain(stale);
  await s.untouched();
  // The way out needs no user: the same round is sent again.
  const { round } = s.round();
  expectCliOk(await s.tell());
  expect(s.round().round).toBe(round);
  expectCliOk(await s.pass(await s.report(), true));
});

test("a report cannot lose a finding between two messages, in any order", async () => {
  for (const later of ["zero", "blocked", "told"] as const) {
    const s = await finalRound();
    await s.report();
    s.live.base = B2;
    expectCliOk(await s.as(rescope));
    await s.updateOk(checks);
    await s.report(s.rev, " serious F1", 1, B1);
    if (later === "blocked")
      expectCliOk(await s.run(["report", key, "--body", "Blocked: Check the base"], s.rev));
    if (later === "zero") {
      expect((await s.pass(await s.report(), true)).stderr).toContain("record all reported");
      await s.untouched();
    }
    const n = sentTexts(s.host, s.rev).length;
    expect((await s.tell()).stderr).toContain("record all reported");
    expect((await s.as(rescope)).stderr).toContain("record all reported");
    expect(sentTexts(s.host, s.rev)).toHaveLength(n);

    await s.updateOk({ findings: [finding("F1")], dispositions: { F1: "accepted" } });
    if (later !== "zero") expectCliOk(await s.tell());
    // Recorded, it still needs the user, however often Review says 0 after it.
    expect((await s.pass(await s.report(), true)).stderr).toContain("serious new regression");
    s.live.base = B3;
    expect((await s.as(rescope)).stderr).toContain("serious new regression");
    await s.untouched();
  }
});

test.each([
  ["no head on the first line", `Final: 1 findings\nHead: ${H1}\nF1 (high): lost write`, true],
  ["the count as a word", `Final: one finding at ${H1} on ${B1}\nF1 (high): lost write`, true],
  ["no IDs", `Final: 1 finding at ${H1} on ${B1}\nretry loses a write`, false],
  ["no batch at all", "Final: unable to review", false],
])("a Final with %s cannot be passed over", async (_, body, named) => {
  for (const finalRound of [true, false]) {
    const s = await setup();
    await s.updateOk({ ...checks, finalRound });
    expectCliOk(await s.run(["report", key, "--body", body], s.rev));
    const { token } = s.store().latestReviewReport(s.captainId, s.task.id, s.rev)!;
    const why = named ? "record all reported" : "cannot tell which findings";
    expect((await s.tell()).stderr).toContain(why);
    s.live.base = B2;
    expect((await s.as(rescope)).stderr).toContain(why);
    s.live.base = B1;
    expect((await s.pass(await s.report())).stderr).toContain(why);
    await s.untouched();
    if (named) continue;
    // The Captain reads it, records what it holds, and goes on without the user.
    await s.updateOk({ dispositions: { [token!]: "read, nothing more to record" } });
    expectCliOk(await s.pass(await s.report()));
  }
});

test("a round from before reports named their base needs a recheck, not the user", async () => {
  for (const finalRound of [true, false]) {
    const s = await setup();
    await s.updateOk({ ...checks, finalRound });
    expectCliOk(await s.run(["report", key, "--body", "Final: 0 findings at " + H1], s.rev));
    const { token } = s.store().latestReviewReport(s.captainId, s.task.id, s.rev)!;
    const refused = await s.pass(token!);
    expect(refused.stderr).toContain("does not name head");
    expect(refused.stderr).toContain("bb captain tell " + key);
    expectCliOk(await s.tell());
    await s.updateOk(checks);
    expectCliOk(await s.pass(await s.report()));
  }
});

test("a final round waits for a Review that is still at work on it", async () => {
  const s = await finalRound();
  const before = s.round();
  s.live.base = B2;
  for (const activity of [
    { status: "active" as const },
    { status: "idle" as const, activity: { ...quiet, activeBackgroundAgentCount: 1 } },
  ]) {
    s.host.updateThread(s.rev, activity);
    const busy = await s.as(rescope);
    expect(busy.stderr).toContain("Review is still working on it");
    expect(busy.stderr).not.toContain("bb captain ask");
    expect(s.round()).toEqual(before);
  }
  // It reported, though its turn has not ended.
  s.host.updateThread(s.rev, { status: "active" });
  await s.report();
  expectCliOk(await s.as(rescope));
  // Main moves again before the tell.
  s.live.base = B3;
  expectCliOk(await s.as(rescope));
  expect(s.round()).toMatchObject({ round: 3, priorBase: B1, baseSha: B3, finalRound: true });
});

test("a Review that stalled or answered Blocked does not hold the final round", async () => {
  for (const blocked of [false, true]) {
    const s = await finalRound();
    if (blocked)
      expectCliOk(await s.run(["report", key, "--body", "Blocked: Check the scope"], s.rev));
    else
      s.host.updateThread(s.rev, {
        status: "idle",
        activity: quiet,
      });
    s.live.base = B2;
    expectCliOk(await s.as(rescope));
    expectCliOk(await s.tell());
    await s.updateOk(checks);
    expectCliOk(await s.pass(await s.report()));
  }
});

test("tell sends the same final round again, also after main moved, until a report counts", async () => {
  const s = await finalRound();
  await s.report();
  s.live.base = B2;
  expectCliOk(await s.as(rescope));
  s.live.base = B3;
  const { round } = s.round();
  for (let i = 0; i < 2; i++) expectCliOk(await s.tell());
  expect(sentTexts(s.host, s.rev).at(-1)).toContain(`"baseSha":"${B2}"`);
  expect(s.round()).toMatchObject({ round, baseSha: B2, finalRound: true });
  await s.updateOk(checks);
  const token = await s.report();
  expect((await s.pass(token)).stderr).toContain("base changed without rescope");
  s.live.base = B2;
  expect((await s.tell()).stderr).toContain("Review already reported");
  expectCliOk(await s.pass(token));
});

test("a Review replaced after the rescope counts only for the base it names", async () => {
  const s = await finalRound();
  await s.report();
  s.live.base = B2;
  expectCliOk(await s.as(rescope));
  await s.updateOk(checks);
  await s.report(s.rev, " F1", 1, B1);

  // Its replacement was started on the old base, and attached only now.
  const store = s.store();
  const next = "thr_replacement";
  store.putCrewRole({ ...store.crewRole(s.rev)!, threadId: next });
  recoverReviewer({ store, now: () => s.host.now() }, s.captainId, s.task.id, s.rev, next);
  expect(s.round().reviewerThreadId).toBe(next);
  const report = (base: string) => {
    store.postReport({
      threadId: next,
      taskId: s.task.id,
      taskKey: key,
      commentId: "comment-" + base,
      firstLine: `Final: 0 findings at ${H1} on ${base}`,
      createdAt: s.host.now(),
      wake: { captainId: s.captainId, text: "wake" },
    });
    return store.latestReviewReport(s.captainId, s.task.id, next)!.token!;
  };
  expect((await s.pass(report(B1), true)).stderr).toContain("does not name head");
  // What the replaced Review found is still to be recorded.
  expect((await s.pass(report(B2), true)).stderr).toContain("record all reported");
  await s.untouched();
});

test("a final round refuses every other move without the user", async () => {
  const s = await finalRound();
  await s.report();
  const before = s.round();
  const start = { ...s.live };
  const cases = [
    [{}, "the base has not moved"],
    [{ head: H2 }, "the review head changed"],
    [{ base: B2, head: H2 }, "the review head changed"],
    [{ base: B2, baseMove: "rewritten" }, "the base was rewritten"],
    [{ base: B2, baseMove: "conflict" }, "the head conflicts with the new base"],
    [{ base: B2, baseMove: new Error("git timed out") }, "could not check the new base"],
  ] as const;
  for (const [change, why] of cases) {
    Object.assign(s.live, start, change);
    const { exitCode, stderr } = await s.as(rescope);
    expect(exitCode, why).toBe(1);
    expect(stderr).toContain(cannotAdvance + ": " + why);
    expect(stderr).toContain("bb captain ask --task " + key + " with a fresh Fix & check decision");
    if (!why.startsWith("could not check"))
      expect(stderr).not.toContain("bb captain round rescope");
    expect(s.round()).toEqual(before);
  }
  await s.untouched();
});

test("a final round refuses another base ref and names the ask, not the rescope", async () => {
  const s = await finalRound();
  const token = await s.report();
  const before = s.round();
  s.task.description = "Target branch: feature\nRemote: yes";
  const verdict = await s.pass(token, true);
  expect(verdict.stderr).toContain("the base ref changed");
  expect(verdict.stderr).toContain("bb captain ask --task " + key);
  expect(verdict.stderr).not.toContain("bb captain round rescope");
  expect((await s.as(rescope)).stderr).toContain(cannotAdvance + ": the base ref changed");
  expect(s.live.baseMoves).toEqual([]);
  expect(s.round()).toEqual(before);
});

test("a head pushed after the rescope still stops the final round", async () => {
  const s = await finalRound();
  await s.report();
  s.live.base = B2;
  expectCliOk(await s.as(rescope));
  s.live.head = H2;
  expect((await s.tell()).stderr).toContain(cannotAdvance);
  expect((await s.as(rescope)).stderr).toContain("the review head changed");
});

test("a moved base does not carry a final-round regression past the user", async () => {
  const s = await finalRound();
  await s.report(s.rev, " serious F1", 1);
  s.live.base = B2;
  expect((await s.as(rescope)).stderr).toContain("record all reported finding IDs");
  await s.updateOk({ findings: [finding("F1")], dispositions: { F1: "accepted" } });
  const before = s.round();
  expect((await s.as(rescope)).stderr).toContain("serious new regression in final round");
  expect(s.round()).toEqual(before);
});

test("a local final round follows its base in the server-host checkout", async () => {
  const s = await finalRound("none");
  await s.report();
  const commitMain = (...args: string[]) => s.commitOn("main", ...args);
  s.live.base = commitMain("--allow-empty", "-m", "main moved");
  expectCliOk(await s.as(rescope));
  expect(s.round()).toMatchObject({ round: 2, finalRound: true, baseSha: s.live.base });
  expectCliOk(await s.tell());
  await s.updateOk(checks);
  expectCliOk(await s.pass(await s.report()));
  const before = s.round();
  commitMain("--amend", "--allow-empty", "-m", "main rewritten");
  expect((await s.as(rescope)).stderr).toContain("the base was rewritten");
  expect(s.round()).toEqual(before);
});

test("a non-final round keeps a late finding, and refuses a report about its old base", async () => {
  const s = await setup();
  await s.updateOk(checks);
  await s.report();
  s.live.base = B2;
  expectCliOk(await s.as(rescope));
  const late = await s.report(s.rev, " F1", 1, B1);
  expect((await s.tell()).stderr).toContain("record all reported");
  await s.updateOk({ ...checks, findings: [finding("F1")], dispositions: { F1: "fixed" } });
  expect((await s.pass(late)).stderr).toContain("does not name head");
  await s.untouched();
  expectCliOk(await s.tell());
  await s.updateOk(checks);
  expectCliOk(await s.pass(await s.report()));
  expect(s.round().findings).toMatchObject([{ id: "F1", introduced: 2 }]);
});
