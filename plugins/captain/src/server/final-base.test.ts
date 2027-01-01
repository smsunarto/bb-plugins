import { expect, test } from "vite-plus/test";
import { checks, finding, H1, key, setup } from "../../test/review-round.ts";
import { deferred, expectCliOk, sentTexts } from "../../test/test-host.ts";
import { recoverReviewer } from "./rounds.ts";

const B1 = "b".repeat(40);
const B2 = "d".repeat(40);
const B3 = "f".repeat(40);
const rescope = ["round", "rescope", key, "--reason", "main moved"];

async function finalRound(remote?: string) {
  const s = await setup(remote);
  await s.updateOk({ ...checks, finalRound: true });
  return s;
}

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
