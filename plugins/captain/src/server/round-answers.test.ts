import { expect, test } from "vite-plus/test";
import { checks, finding, H1, H2, key, setup } from "../../test/review-round.ts";
import { expectCliOk, sentTexts } from "../../test/test-host.ts";
import { attachReviewer } from "./rounds.ts";
import type { Round } from "./store/rounds.ts";

type Session = Awaited<ReturnType<typeof setup>>;
const B1 = "b".repeat(40);
const B2 = "d".repeat(40);
const minor = { severity: "low", blocker: false, detail: "typo" };
const settled = (...tokens: string[]) => ({
  dispositions: Object.fromEntries(tokens.map((token) => [token, "read, nothing more to record"])),
});

/** Move the clock on, so that what follows is later than what was saved before. */
const later = (s: Session) => s.host.setNow(s.host.now() + 1000);

/** Save the round again exactly as given, as the build before #628 did. */
const saveOld = (s: Session, patch: Partial<Round>) => {
  later(s);
  s.store().saveRound({ ...s.round(), ...patch }, s.host.now());
};

/**
 * Round 2 as a build before #628 left it: its first Review was replaced, and the replacement was
 * saved with floor 0. Round 1's report was handled then, but no finding of it is new in round 2.
 */
async function replacedBefore628(finalRound = true) {
  const s = await setup();
  const closed = await s.report(s.rev, " F1", 1);
  await s.updateOk({ findings: [finding("F1")], dispositions: { F1: "fixed" } });
  s.live.head = H2;
  const reportFloor = s.store().latestReviewReport(s.captainId, s.task.id, s.rev)!.id;
  saveOld(s, { round: 2, currentSha: H2, priorSha: H1, priorBase: B1, reportFloor });
  later(s);
  const next = await s.dispatch(key, "Review", ["--again"]);
  await s.updateOk({ finalRound });
  const db = s.host.bb.storage.database();
  db.prepare("UPDATE review_rounds SET report_floor=0 WHERE reviewer_thread_id=?").run(next);
  expect(s.round()).toMatchObject({ round: 2, reviewerThreadId: next, finalRound });
  // A fallback archives the Review it replaces.
  s.host.updateThread(s.rev, { archivedAt: s.host.now() });
  later(s);
  return { ...s, closed, next };
}

/** Open the question now. */
function asked(s: Session) {
  later(s);
  const { id } = s.store().openAsk({
    captainId: s.captainId,
    taskKey: key,
    issueId: s.task.id,
    kind: "decision",
    text: "Fix and review again?",
    detail: "Review found a regression.",
    options: ["Fix & check", "Hold"],
    askedAt: s.host.now(),
  });
  later(s);
  return id;
}
/** The user answers `Fix & check` now. */
function answer(s: Session, id: string) {
  s.store().answerAsk(id, "Fix & check", "user", s.host.now());
  later(s);
  return id;
}
const answered = (s: Session) => answer(s, asked(s));
const reopen = (s: Session, id: string) =>
  s.as(["round", "rescope", key, "--after-ask", id, "--reason", "fix it"]);

test.each([true, false])(
  "a round replaced before #628 asks for nothing it closed (final: %s)",
  async (finalRound) => {
    const s = await replacedBefore628(finalRound);
    await s.host.reload();
    // A tell and a verdict read the same reports.
    await s.report(s.next, "", 0, B2);
    expectCliOk(await s.tell());
    const token = await s.report(s.next);
    await s.updateOk(checks);
    expectCliOk(await s.pass(token));
  },
);

test("a round replaced before #628 still asks for what the replaced Review found in it", async () => {
  const s = await replacedBefore628();
  const late = await s.report(s.rev, " serious F2", 1);
  const token = await s.report(s.next);
  await s.updateOk(checks);
  const refused = await s.pass(token);
  expect(refused.stderr).toContain(`Review report ${late} counts 1`);
  expect(refused.stderr).not.toContain(s.closed);
  // Another replacement hides it neither.
  const deps = { ...s.host.server, bb: s.host.bb, now: s.host.now, wakeCheck: () => {} };
  attachReviewer(deps, s.round(), s.rev);
  s.host.updateThread(s.rev, { archivedAt: null });
  s.host.updateThread(s.next, { archivedAt: s.host.now() });
  expect((await s.tell()).stderr).toContain(`Review report ${late} counts 1`);
  await s.untouched();
});

test("settling reports, and nothing else, keeps the user's Fix & check", async () => {
  for (const old of [true, false]) {
    const s = old ? await replacedBefore628() : await setup();
    if (!old) await s.updateOk({ finalRound: true });
    const uncounted = await s.report(s.rev, "", 1);
    const unreadable = await s.report(s.rev, " F1", 1);
    const row = s.store().reportByToken(s.captainId, unreadable)!;
    const comments = s.host.tasks.comments;
    comments.splice(
      comments.findIndex(({ id }) => id === row.commentId),
      1,
    );
    const id = answered(s);
    const refused = await reopen(s, id);
    expect(refused.stderr).toContain(uncounted);
    expect(refused.stderr).toContain(unreadable);
    // In one update or in several, also across a restart.
    await s.updateOk(settled(uncounted));
    later(s);
    await s.host.reload();
    await s.updateOk(settled(unreadable));
    later(s);
    const { round } = s.round();
    expectCliOk(await reopen(s, id));
    expect(s.round()).toMatchObject({ round: round + 1, finalRound: false });
    // Used once, it opens nothing more.
    await s.updateOk({ finalRound: true });
    expect((await reopen(s, id)).stderr).toContain("invalid final round approval");
  }
});

test("reports settled before the fix do not cost the answer either", async () => {
  const s = await replacedBefore628();
  const unsettled = await s.report(s.next, "", 1);
  const id = answered(s);
  // Two saves of the old build, each with floor 0.
  for (const token of [s.closed, unsettled]) {
    const { dispositions, currentSha: head } = s.round();
    const settledNow = {
      ...dispositions,
      [token]: { reason: "closed in round 1", round: 2, head },
    };
    saveOld(s, { dispositions: settledNow, reportFloor: 0 });
  }
  await s.host.reload();
  later(s);
  expectCliOk(await reopen(s, id));
});

test("anything else saved after the answer still needs a fresh one", async () => {
  type Case = Session & { settledBefore: string };
  const cases: [string, (s: Case, old: string) => Promise<unknown> | void][] = [
    ["a new finding", (s) => s.updateOk({ findings: [finding("F2")] })],
    [
      "a new finding beside it",
      (s, old) => s.updateOk({ ...settled(old), findings: [finding("F2")] }),
    ],
    ["a reopened finding", (s) => s.updateOk({ findings: [finding("F1")] })],
    [
      "a finding reopened and closed again",
      async (s, old) => {
        await s.updateOk({ findings: [finding("F1")] });
        await s.updateOk({ dispositions: { F1: "fixed" } });
        await s.updateOk(settled(old));
      },
    ],
    ["a finding's disposition", (s) => s.updateOk({ dispositions: { F1: "accepted" } })],
    ["a report's reason rewritten", (s) => s.updateOk(settled(s.settledBefore))],
    ["a report's reason removed", (s) => saveOld(s, { dispositions: {} })],
    [
      "an Implement report settled",
      (s) =>
        s.updateOk(settled(s.store().latestReviewReport(s.captainId, s.task.id, s.impl)!.token!)),
    ],
    ["check evidence", (s) => s.updateOk(checks)],
    ["a new head", (s) => saveOld(s, { currentSha: "f".repeat(40) })],
    ["another base ref", (s) => saveOld(s, { baseRef: "release" })],
    ["a rewritten base", (s) => saveOld(s, { baseSha: B2 })],
    ["another Review", (s) => saveOld(s, { reviewerThreadId: s.rev })],
  ];
  for (const [what, change] of cases) {
    const base = await replacedBefore628();
    const settledBefore = await base.report(base.rev, "", 1);
    const s = { ...base, settledBefore };
    await s.updateOk({ dispositions: { [settledBefore]: "a typo" } });
    await s.report(s.impl);
    const old = await s.report(s.rev, "", 1);
    const id = answered(s);
    await change(s, old);
    later(s);
    if (!Object.hasOwn(s.round().dispositions, old)) await s.updateOk(settled(old));
    const before = s.round();
    expect((await reopen(s, id)).stderr, what).toContain("invalid final round approval");
    expect(s.round(), what).toEqual(before);
  }
});

test.each([
  ["the answer", true, true],
  ["the answer", true, false],
  ["the question, before the answer", false, true],
  ["the question, before the answer", false, false],
])(
  "a report from after %s needs a fresh one (%s, recorded: %s)",
  async (_, answeredFirst, record) => {
    const s = await replacedBefore628();
    const id = asked(s);
    if (answeredFirst) answer(s, id);
    const late = await s.report(s.rev, record ? " serious F2" : " serious, no ID", 1);
    later(s);
    if (!answeredFirst) answer(s, id);
    expect((await reopen(s, id)).stderr).toContain(`Review report ${late} counts 1`);
    await s.updateOk(record ? { findings: [finding("F2")] } : settled(late));
    later(s);
    expect((await reopen(s, id)).stderr).toContain("invalid final round approval");
    expectCliOk(await reopen(s, answered(s)));
  },
);

test("a report from after the question, settled before the answer, needs a fresh one", async () => {
  const s = await replacedBefore628();
  const id = asked(s);
  await s.updateOk(settled(await s.report(s.rev, " serious, no ID", 1)));
  later(s);
  answer(s, id);
  expect((await reopen(s, id)).stderr).toContain("invalid final round approval");
  expectCliOk(await reopen(s, answered(s)));
});

test("a report Linear held up past the question counts from when it landed", async () => {
  const s = await replacedBefore628();
  const submitted = s.host.now();
  const id = answered(s);
  const late = await s.report(s.rev, " serious, no ID", 1);
  const db = s.host.bb.storage.database();
  // As the write journal leaves it: submitted before the question, committed after the answer.
  for (const sql of [
    "UPDATE crew_reports SET created_at=? WHERE lookup_token=?",
    "UPDATE write_intents SET created_at=? WHERE operation_id=(SELECT linear_comment_id FROM crew_reports WHERE lookup_token=?)",
  ])
    expect(db.prepare(sql).run(submitted, late).changes).toBe(1);
  await s.updateOk(settled(late));
  later(s);
  expect((await reopen(s, id)).stderr).toContain("invalid final round approval");
});

test("one refusal names every report, and one update settles them", async () => {
  for (const finalRound of [true, false]) {
    const s = await setup();
    await s.updateOk({ ...checks, finalRound });
    const line = `Final: 1 finding at ${H1} on ${B1}\n`;
    const covered = await s.raw(line + "F1 (low): typo");
    await s.updateOk({ findings: [{ id: "F1", ...minor }] });
    const tokens = [
      await s.raw("Final: unable to count"),
      await s.raw(line + "a typo with no ID"),
      await s.raw(line + "F7 (low): not recorded"),
    ];
    const token = await s.report();
    const n = sentTexts(s.host, s.rev).length;
    for (const run of [s.tell, () => s.pass(token)]) {
      const { stderr } = await run();
      for (const each of tokens) expect(stderr).toContain(`"${each}":"<what it holds>"`);
      expect(stderr).toContain("does not know F7");
      expect(stderr).not.toContain(covered);
      expect(stderr!.match(/"dispositions"/gu)).toHaveLength(1);
    }
    expect(sentTexts(s.host, s.rev)).toHaveLength(n);
    await s.updateOk({ ...settled(...tokens.slice(0, 2)), findings: [{ id: "F7", ...minor }] });
    expectCliOk(await s.pass(token));
  }
});
