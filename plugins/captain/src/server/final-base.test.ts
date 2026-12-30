import { expect, test } from "vite-plus/test";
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
  ["no head on the first line", `Final: 1 findings\nHead: ${H1}\nF1 (high): lost write`, false],
  ["the count as a word", `Final: one finding at ${H1} on ${B1}\nF1 (high): lost write`, true],
  ["no IDs", `Final: 1 finding at ${H1} on ${B1}\nretry loses a write`, false],
  ["no batch at all", "Final: unable to review", true],
])("a Final with %s cannot be passed over", async (_, body, uncounted) => {
  for (const finalRound of [true, false]) {
    const s = await setup();
    await s.updateOk({ ...checks, finalRound });
    const token = await s.raw(body);
    const why = uncounted ? "cannot tell how many findings" : "record all reported";
    expect((await s.tell()).stderr).toContain(why);
    s.live.base = B2;
    expect((await s.as(rescope)).stderr).toContain(why);
    s.live.base = B1;
    expect((await s.pass(await s.report())).stderr).toContain(why);
    await s.untouched();
    // The Captain reads it, records what it holds, and goes on without the user.
    await s.updateOk({ dispositions: { [token]: "read, nothing more to record" } });
    expectCliOk(await s.pass(await s.report()));
  }
});

const typed = "Final: 1 finding\nF1 (low): typo\nAttachments: x.ts (attached)";
test.each(["typed attachment line", "deleted comment", "changed comment", "expired file"])(
  "a report with a %s is settled by its token in any round",
  async (kind) => {
    for (const finalRound of [true, false]) {
      const s = await setup();
      await s.updateOk({ ...checks, finalRound });
      const file = "11111111-1111-4111-8111-111111111111";
      const attached = kind === "expired file";
      const files = s.host.tasks.attachments;
      if (attached) files.set(s.task.id, [{ id: file, fileName: "x.ts" }]);
      const token = await s.raw(attached ? typed.replace("x.ts (attached)", file) : typed);
      const { commentId } = s.store().reportByToken(s.captainId, token)!;
      const comments = s.host.tasks.comments;
      const at = comments.findIndex((c) => c.id === commentId);
      if (attached) files.clear();
      if (kind === "deleted comment") comments.splice(at, 1);
      if (kind === "changed comment") comments[at]!.body = "Final: 0 findings";
      expect((await s.as(["report", "show", token])).exitCode).toBe(1);

      const refused = await s.tell();
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain(`"dispositions":{"${token}"`);
      expect(refused.stderr).toContain(
        kind.endsWith("comment") ? "cannot read Review report" : "record all reported",
      );
      await s.updateOk({ dispositions: { [token]: "typo, dropped" } });
      expectCliOk(await s.tell());
      await s.updateOk(checks);
      expectCliOk(await s.pass(await s.report()));
    }
  },
);

test("a report is settled by what the round records, not by the old findings it names", async () => {
  // F1, serious, was found and fixed in round 1.
  const fixed = async (final: boolean) => {
    const s = await setup();
    await s.report(s.rev, " F1", 1);
    await s.updateOk({ findings: [finding("F1")], dispositions: { F1: "fixed" } });
    s.live.head = H2;
    const tell = ["tell", key, "--role", "Review", "--message", "recheck"];
    expectCliOk(await s.as(final ? [...tell, "--final"] : tell));
    await s.updateOk(checks);
    return s;
  };
  const minor = { severity: "low", blocker: false, detail: "typo" };
  for (const final of [true, false]) {
    // F9a: a report nobody can count that confirms the fix.
    let s = await fixed(final);
    let token = await s.raw("Final: no findings (F1 confirmed fixed)");
    await s.updateOk({ dispositions: { [token]: "F1 confirmed fixed, nothing new" } });
    expectCliOk(await s.tell());
    await s.updateOk(checks);
    expectCliOk(await s.pass(await s.report(s.rev, "\nF1 fixed")));

    // F9b: the finding it counts has no ID, and the old one has.
    s = await fixed(final);
    const line = `Final: 1 finding at ${H2} on ${B1}`;
    token = await s.raw(`${line}\nF1 confirmed fixed.\nTypo in README (no ID).`);
    expect((await s.pass(token)).stderr).toContain("counts 1, this round has 0");
    await s.updateOk({ findings: [{ id: "F2", ...minor }] });
    expect((await s.pass(token)).stderr).toContain("counts 1, this round has 0");
    await s.updateOk({ dispositions: { [token]: "the typo is F2" } });
    expectCliOk(await s.pass(token));

    // F9c: the new one is unknown, and round update is the way out.
    s = await fixed(final);
    token = await s.raw(`${line}\nF1 verified fixed.\nF2 (low): small typo`);
    const refused = await s.pass(token);
    expect(refused.stderr).toContain("does not know F2");
    expect(refused.stderr).toContain("fix: bb captain round update " + key);
    await s.updateOk({ findings: [{ id: "F2", ...minor }] });
    expectCliOk(await s.pass(token));
  }
});

test("a finding recorded for one report does not count for another", async () => {
  const minor = { severity: "low", blocker: false, detail: "typo" };
  for (const finalRound of [true, false]) {
    const start = async () => {
      const s = await setup();
      await s.updateOk({ ...checks, finalRound });
      return s;
    };
    const line = `Final: 1 finding at ${H1} on ${B1}\n`;
    const refusedEverywhere = async (s: Awaited<ReturnType<typeof setup>>, token: string) => {
      const why = `Review report ${token} counts 1, this round has 0`;
      expect((await s.pass(token, true)).stderr).toContain(why);
      expect((await s.tell()).stderr).toContain(why);
      s.live.base = B2;
      expect((await s.as(rescope)).stderr).toContain(why);
      s.live.base = B1;
      await s.untouched();
    };
    const blocked = finalRound ? "serious new regression in final round" : "unresolved blockers";

    // The second report gives its serious finding no ID.
    let s = await start();
    await s.raw(line + "F1 (low): typo");
    await s.updateOk({ findings: [{ id: "F1", ...minor }] });
    let token = await s.raw(line + "high: retry loses the write");
    await refusedEverywhere(s, token);
    // Recorded and settled, it still holds the ship ask.
    await s.updateOk({ findings: [finding("F2")], dispositions: { [token]: "it is F2" } });
    expect((await s.pass(token, true)).stderr).toContain(blocked);

    // An older finding is back beside a new one.
    s = await start();
    await s.updateOk({ findings: [{ id: "F1", ...minor }], dispositions: { F1: "fixed" } });
    await s.report();
    s.live.base = B2;
    expectCliOk(await s.as(rescope));
    await s.updateOk(checks);
    await s.raw(`Final: 1 finding at ${H1} on ${B2}\nF2 (low): typo`);
    await s.updateOk({ findings: [{ id: "F2", ...minor }] });
    token = await s.raw(`Final: 1 finding at ${H1} on ${B2}\nF1 high is back`);
    expect((await s.pass(token, true)).stderr).toContain("counts 1, this round has 0");
    await s.untouched();
    await s.updateOk({ findings: [finding("F1")] });
    expect((await s.pass(token, true)).stderr).toContain(blocked);

    // Two reports that name the same recorded finding need nothing more.
    s = await start();
    await s.raw(line + "F1 (low): typo");
    await s.updateOk({ findings: [{ id: "F1", ...minor }] });
    expectCliOk(await s.pass(await s.raw(line + "F1 (low): the same typo")));
  }
});

test("rescope on an unmoved base is not quiet once Review reported on it", async () => {
  for (const finalRound of [true, false]) {
    const s = await setup();
    await s.updateOk({ ...checks, finalRound });
    await s.report();
    s.live.base = B2;
    expectCliOk(await s.as(rescope));
    expectCliOk(await s.as(rescope));
    expectCliOk(await s.tell());
    await s.report(s.rev, " F1", 1);
    await s.updateOk({ findings: [finding("F1")], dispositions: { F1: "accepted" } });
    const before = s.round();
    const refused = await s.as(rescope);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(
      finalRound ? "serious new regression in final round" : "Review already reported",
    );
    expect(s.round()).toEqual(before);
  }
});

test("reports cost one read of the comments together, and none when there is nothing to record", async () => {
  const readsOf = async (...bodies: string[]) => {
    const s = await finalRound();
    for (const body of bodies) await s.raw(body);
    await s.updateOk({ findings: [{ ...finding("F1"), severity: "low", blocker: false }] });
    const reads = () => s.host.tasks.calls.filter((c) => c.method === "listComments").length;
    const before = reads();
    expectCliOk(await s.tell());
    return reads() - before;
  };
  const other = await readsOf("Final: 0 findings");
  const two = await readsOf("Final: 1 finding\nF1 one", "Final: 1 finding\nF1 two");
  expect(two - other).toBe(1);
});

test("a rescope reads crew only while a report is owed", async () => {
  const s = await finalRound();
  const lists = () => s.host.sdkCalls("threads.list").length;
  await s.report();
  s.live.base = B2;
  let before = lists();
  expectCliOk(await s.as(rescope));
  const reported = lists() - before;
  s.host.setNow(s.host.now() + 1);
  expectCliOk(await s.tell());
  s.host.updateThread(s.rev, { status: "idle" });
  s.live.base = B3;
  before = lists();
  expectCliOk(await s.as(rescope));
  expect(lists() - before).toBeGreaterThan(reported);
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
  const deps = { ...s.host.server, bb: s.host.bb, now: s.host.now, wakeCheck: () => {} };
  recoverReviewer(deps, s.captainId, s.task.id, s.rev, next);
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

test("a final round on a base that never moved cannot be rescoped", async () => {
  const s = await finalRound();
  const before = s.round();
  expect((await s.as(rescope)).stderr).toContain(cannotAdvance + ": the base has not moved");
  expect(s.round()).toEqual(before);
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
