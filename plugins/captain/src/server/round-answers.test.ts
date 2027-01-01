import { expect, test } from "vite-plus/test";
import { finding, H1, H2, key, setup } from "../../test/review-round.ts";
import { expectCliOk } from "../../test/test-host.ts";
import type { Round } from "./store/rounds.ts";

type Session = Awaited<ReturnType<typeof setup>>;
const B1 = "b".repeat(40);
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
