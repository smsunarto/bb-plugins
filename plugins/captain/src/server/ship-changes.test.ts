/** Request changes on a ship ask: its words reach the Captain, and it opens one more round. */
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { isShipApproval } from "../contract/ship.ts";
import { checks, H1, H2, key, setup } from "../../test/review-round.ts";
import { expectCliOk, expectCliRefused, parseCliJson } from "../../test/test-host.ts";

const WORDS = "Rename the button.\nThen ship it.";
const CHANGES = "Request changes";

/** A final round passed at `H1` with its ship ask open. */
async function shipAsked(finalRound = true) {
  const s = await setup();
  await s.updateOk({ ...checks, finalRound });
  expectCliOk(await s.pass(await s.report(), true));
  const [ask] = s.store().asksOf(s.captainId, { open: true });
  expect(ask).toMatchObject({ kind: "ship", head: H1, options: ["Ship", "Hold"] });
  later(s);
  const resolve = (answer: string, ...extra: string[]) =>
    s.host.runCli(["ask", "resolve", ask!.id, "--answer", answer, ...extra]);
  const rescope = (id = ask!.id) =>
    s.as(["round", "rescope", key, "--after-ask", id, "--reason", "the user's changes"]);
  return { ...s, id: ask!.id, resolve, rescope, ask: () => s.store().ask(ask!.id)! };
}
const later = (s: { host: { setNow: (at: number) => void; now: () => number } }) =>
  s.host.setNow(s.host.now() + 1000);

test("the answer and its words reach the Captain, the task and ask show, and never ship", async () => {
  const s = await shipAsked();
  s.host.sent.length = 0;
  expectCliOk(await s.resolve(CHANGES, "--feedback", WORDS));
  expect(s.host.sent).toEqual([
    expect.objectContaining({
      threadId: s.captainId,
      text: expect.stringMatching(
        /^\[captain\] a1 answered "Request changes" · BBP-1 [^\n]+@a{40}\n\nFeedback:\nRename the button\.\nThen ship it\.$/u,
      ),
    }),
  ]);
  expect(s.host.tasks.comments.map(({ body }) => body)).toContain(
    `Answered: Request changes (${s.id})\n\n${WORDS}`,
  );
  const shown = parseCliJson((await s.as(["ask", "show", s.id, "--json"])).stdout).results[0];
  expect(shown).toMatchObject({
    state: "answered",
    answer: CHANGES,
    feedback: WORDS,
    answeredBy: "user",
    head: H1,
  });
  expect(isShipApproval(s.ask().answer)).toBe(false);
  const { results } = (await s.host.callRpc("shipReady", {
    captainId: s.captainId,
    askIds: [s.id],
  })) as { results: unknown[] };
  expect(results).toEqual([{ askId: s.id, state: "stopped", reason: "Already answered" }]);
  // No later Ship can turn it around, and the task does not read as approved.
  expectCliRefused(await s.resolve("Ship"), "already answered");
  const { tasks } = (await s.host.callRpc("activeTasks", { captainId: s.captainId })) as {
    tasks: { key: string; review?: string }[];
  };
  expect(tasks.find((task) => task.key === key)?.review).not.toBe("approved");
});

test("Request changes needs words, no other ship answer takes any, and Hold still does what it did", async () => {
  const s = await shipAsked();
  for (const bare of [CHANGES, `${CHANGES} `, ` ${CHANGES}\n`])
    expectCliRefused(await s.resolve(bare), "say what to change");
  for (const answer of ["Ship", "Hold"])
    expectCliRefused(
      await s.resolve(answer, "--feedback", WORDS),
      "only Request changes takes feedback",
    );
  await expect(s.host.callRpc("resolveAsk", { askId: s.id, answer: CHANGES })).rejects.toThrow(
    /say what to change/u,
  );
  // The words are the user's alone.
  expectCliRefused(
    await s.as(["ask", "resolve", s.id, "--answer", CHANGES, "--feedback", WORDS]),
    "only the user ships a change or asks for changes",
  );
  expect(s.ask().answer).toBeNull();
  expectCliOk(await s.resolve("Hold"));
  expect(s.ask()).toMatchObject({ answer: "Hold", feedback: null, answeredBy: "user" });
});

test("it opens one round after a final one, and only one", async () => {
  const s = await shipAsked();
  expectCliRefused(await s.rescope(), "invalid final round approval");
  expectCliOk(await s.resolve(CHANGES, "--feedback", WORDS));
  later(s);
  // Implement has pushed the changes: a final round takes the new head only with the answer.
  s.live.head = H2;
  const refused = await s.tell();
  expectCliRefused(refused, "final round cannot advance");
  expect(refused.stderr).toContain("--after-ask <id> of its ship ask answered Request changes");
  await s.host.reload();
  expectCliOk(await s.rescope());
  expect(s.round()).toMatchObject({
    round: 2,
    finalRound: false,
    currentSha: H2,
    checkEvidence: [],
    rescopeReason: `After ${s.id}: the user's changes`,
  });
  expectCliRefused(await s.rescope(), "--after-ask requires a final round");
  await s.updateOk({ ...checks, finalRound: true });
  later(s);
  expectCliRefused(await s.rescope(), "invalid final round approval");
  // The new head goes to the user in a question of its own.
  expectCliOk(await s.tell());
  expectCliOk(await s.pass(await s.report(), true));
  const [next, ...more] = s.store().asksOf(s.captainId, { open: true });
  expect(more).toEqual([]);
  expect(next).toMatchObject({ kind: "ship", head: H2, answer: null });
  // An answer to it does not make the first one count again.
  later(s);
  expectCliOk(
    await s.host.runCli([
      "ask",
      "resolve",
      next!.id,
      "--answer",
      CHANGES,
      "--feedback",
      "Once more",
    ]),
  );
  later(s);
  expectCliRefused(await s.rescope(), "invalid final round approval");
  expectCliOk(await s.rescope(next!.id));
  expect(s.round()).toMatchObject({ round: 3, finalRound: false });
});

test("no other ship ask opens a round after a final one", async () => {
  const s = await shipAsked();
  const store = s.store();
  const open = (over: { head?: string; issueId?: string; captainId?: string } = {}) =>
    store.openAsk({
      captainId: s.captainId,
      taskKey: key,
      issueId: s.task.id,
      kind: "ship",
      head: H1,
      verdict: "passed",
      text: "Ship it?",
      detail: "Review passed",
      options: ["Ship", "Hold"],
      askedAt: s.host.now(),
      ...over,
    }).id;
  const at = s.host.now() + 500;
  const answer = (id: string, words: string, feedback: string | null, by: "user" | "captain") => {
    store.answerAsk(id, words, by, at, { feedback });
    return id;
  };
  const dismissed = open();
  store.dismissAsk(dismissed, at);
  const cases: [string, string][] = [
    ["open", open()],
    ["dismissed", dismissed],
    ["Ship", answer(open(), "Ship", null, "user")],
    ["Hold", answer(open(), "Hold", null, "user")],
    ["Fix & check", answer(open(), "Fix & check", null, "user")],
    ["no words", answer(open(), CHANGES, null, "user")],
    ["by the Captain", answer(open(), CHANGES, WORDS, "captain")],
    ["another head", answer(open({ head: H2 }), CHANGES, WORDS, "user")],
    ["another task", answer(open({ issueId: "other" }), CHANGES, WORDS, "user")],
    ["another Captain", answer(open({ captainId: "other" }), CHANGES, WORDS, "user")],
  ];
  later(s);
  s.live.head = H2;
  const before = s.round();
  for (const [what, id] of cases) {
    expect((await s.rescope(id)).stderr, what).toContain("invalid final round approval");
    expect(s.round(), what).toEqual(before);
  }
  expectCliOk(await s.rescope(answer(open(), CHANGES, WORDS, "user")));
});

test("anything saved on the round after the answer needs a fresh one", async () => {
  const s = await shipAsked();
  expectCliOk(await s.resolve(CHANGES, "--feedback", WORDS));
  later(s);
  await s.updateOk({ acceptedDecisions: ["Keep the timeout"] });
  later(s);
  expectCliRefused(await s.rescope(), "invalid final round approval");
});

test("after a round that was not final, the changes go to Review without a rescope", async () => {
  const s = await shipAsked(false);
  expectCliOk(await s.resolve(CHANGES, "--feedback", WORDS));
  later(s);
  s.live.head = H2;
  expectCliOk(await s.tell());
  expect(s.round()).toMatchObject({ round: 2, currentSha: H2 });
});

test("help and skills give the Captain the whole way from the user's words to a new ship ask", async () => {
  const { host } = await setup();
  const read = (path: string) =>
    readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replace(/\s+/gu, " ");
  const help = async (...args: string[]) =>
    (await host.runCli([...args, "--help"])).stdout!.replace(/\s+/gu, " ");
  // Implement, then Review, then a new ship ask, with no question on the way.
  for (const text of [await help("verdict"), await help("ask")])
    expect(text).toMatch(
      /Request changes.*Implement.*[Rr]eview.*new ship ask.*(?:without|no question)/u,
    );
  expect(await help("ask", "resolve")).toContain("a ship ask Ship or Request changes");
  expect(await help("round", "rescope")).toMatch(/ship ask.*Request changes/u);

  const heading = "When the user requests changes";
  const ship = read("skills/captain-ship/SKILL.md");
  const steps = ship.split(`### ${heading} `)[1]!.split(" ### ")[0]!;
  expect(steps).toMatch(
    /never ask whether to go on.*--role Implement.*--after-ask <ship ask id>.*reviewed.*new ship ask/u,
  );
  // The review loop sends the Captain there by that name, and the instructions by the skill's.
  expect(read("skills/captain-review-loop/SKILL.md")).toContain(`“${heading}” in \`captain-ship\``);
  expect(read("instructions/captain.md")).toMatch(
    /Request changes on that head's ship ask, permits `round rescope --after-ask`.*on a ship ask, per `captain-ship`/u,
  );
});
