/** Request changes on a ship ask: its words reach the Captain, and it opens one more round. */
import { expect, test } from "vite-plus/test";
import { isShipApproval } from "../core/ship.ts";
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
