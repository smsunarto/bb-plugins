/** Request changes on a ship ask: its words reach the Captain, and it opens one more round. */
import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { isShipApproval } from "../contract/ship.ts";
import { checks, H1, H2, key, setup } from "../../test/review-round.ts";
import { expectCliOk, expectCliRefused, parseCliJson } from "../../test/test-host.ts";

const WORDS = "Rename the button.\nThen ship it.";
const CHANGES = "Request changes";

/** A final round passed at `H1` with its ship ask open. */
async function shipAsked(finalRound = true) {
  const s = await setup();
  await s.updateOk({ ...checks, finalRound });
  const token = await s.report();
  expectCliOk(await s.pass(token, true));
  const [ask] = s.store().asksOf(s.captainId, { open: true });
  expect(ask).toMatchObject({ kind: "ship", head: H1, options: ["Ship", "Hold"] });
  later(s);
  const resolve = (answer: string, ...extra: string[]) =>
    s.host.runCli(["ask", "resolve", ask!.id, "--answer", answer, ...extra]);
  const rescope = (id = ask!.id) =>
    s.as(["round", "rescope", key, "--after-ask", id, "--reason", "the user's changes"]);
  return { ...s, token, id: ask!.id, resolve, rescope, ask: () => s.store().ask(ask!.id)! };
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
  expect(results).toEqual([
    { askId: s.id, state: "stopped", reason: "Already answered", at: expect.any(Number) },
  ]);
  // No later Ship can turn it around, and the task does not read as approved.
  expectCliRefused(await s.resolve("Ship"), "already answered");
  const { tasks } = (await s.host.callRpc("activeTasks", { captainId: s.captainId })) as {
    tasks: { key: string; review?: string }[];
  };
  const row = tasks.find((task) => task.key === key);
  expect(row).toMatchObject({ status: "in_review", ready: true });
  expect(row?.review).not.toBe("approved");
});

test("Request changes in any capitals, with space around it, is Request changes", async () => {
  for (const typed of ["request changes", " REQUEST Changes\n"]) {
    const s = await shipAsked();
    expectCliRefused(await s.resolve(typed), "say what to change");
    expect(s.ask().answer).toBeNull();
    s.host.sent.length = 0;
    expectCliOk(await s.resolve(typed, "--feedback", WORDS));
    expect(s.ask()).toMatchObject({ answer: CHANGES, feedback: WORDS });
    expect(s.host.sent[0]?.text).toContain(`${s.id} answered "Request changes" · `);
    // Said again, it is the same answer.
    expectCliOk(await s.resolve(typed, "--feedback", WORDS));
    later(s);
    expectCliOk(await s.rescope());
  }
  // Ship is still only Ship, and other words are the user's own.
  const s = await shipAsked();
  expectCliOk(await s.resolve("ship"));
  expect(s.ask().answer).toBe("ship");
  expect(isShipApproval(s.ask().answer)).toBe(false);
});

test("space around an answer stays out of the wake and the task comment", async () => {
  const s = await shipAsked();
  s.host.sent.length = 0;
  expectCliOk(await s.resolve(" Hold\n"));
  expect(s.host.tasks.comments.at(-1)?.body).toBe(`Answered: Hold (${s.id})`);
  // One recorded with its space, before Request changes was tidied.
  const { id } = s.store().openAsk({ ...s.ask(), issueId: s.task.id });
  s.store().answerAsk(id, ` ${CHANGES}\n`, "user", s.host.now(), { feedback: WORDS });
  expectCliOk(await s.host.runCli(["ask", "resolve", id]));
  expect(s.host.sent.at(-1)?.text).toMatch(
    /^\[captain\] a2 answered "Request changes" · [^\n]+\n\nFeedback:\nRename the button\./u,
  );
});

test("status says that changes were requested, until a new ship ask or a reviewed new head", async () => {
  const s = await shipAsked();
  const status = async (...args: string[]) => {
    const { rows, cursor } = parseCliJson((await s.as(["status", "--json", ...args])).stdout) as {
      rows: { id: string; state: string; note: string; head: string | null }[];
      cursor: string;
    };
    return { rows: rows.filter((each) => each.id === key && each.head !== null), cursor };
  };
  const ready = [{ state: "ready", head: H1, note: `review passed @${H1} · in_review` }];
  const before = await status();
  expect(before.rows).toMatchObject(ready);
  expectCliOk(await s.resolve(CHANGES, "--feedback", WORDS));
  const changes = [
    { state: "changes", head: H1, note: `changes requested in ${s.id} @${H1} · in_review` },
  ];
  const asked = await status();
  expect(asked.rows).toMatchObject(changes);
  expect((await status("--since", before.cursor)).rows).toMatchObject(changes);
  expect((await s.as(["status"])).stdout).toMatch(
    new RegExp(`^1 changes · [^]*\\n${key}  changes  changes requested in ${s.id} @${H1}`, "u"),
  );
  later(s);
  // The same head can be asked about again, and then that question counts.
  expectCliOk(await s.pass(s.token, true));
  const [again] = s.store().asksOf(s.captainId, { open: true });
  expect(again).toMatchObject({ kind: "ship", head: H1 });
  expect((await status()).rows).toMatchObject(ready);
  expect((await status("--since", asked.cursor)).rows).toMatchObject(ready);
  expectCliOk(
    await s.host.runCli(["ask", "resolve", again!.id, "--answer", CHANGES, "--feedback", WORDS]),
  );
  expect((await status()).rows).toMatchObject([{ state: "changes" }]);
  // Changes to an older head say nothing of a newer one.
  later(s);
  s.live.head = H2;
  expectCliOk(await s.rescope(again!.id));
  await s.updateOk({ ...checks, finalRound: true });
  expectCliOk(await s.tell());
  expectCliOk(await s.pass(await s.report()));
  expect((await status()).rows).toMatchObject([{ state: "ready", head: H2 }]);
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

  // The skill is found by that answer, and a sweep opens no second question for the same head.
  expect(read("skills/captain-ship/SKILL.md").split(" --- ")[0]).toContain(
    "answered Ship or Request changes",
  );
  expect(read("skills/captain-routines/SKILL.md")).toContain(
    "no ship ask for that head, open or answered Ship, Request changes or Hold",
  );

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
