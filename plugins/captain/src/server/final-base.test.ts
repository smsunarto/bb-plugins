import { expect, test } from "vitest";
import { checks, finding, H1, H2, key, setup } from "../../test/review-round.ts";
import { expectCliOk, sentTexts } from "../../test/test-host.ts";

const B1 = "b".repeat(40);
const B2 = "d".repeat(40);
const B3 = "f".repeat(40);
const rescope = ["round", "rescope", key, "--reason", "main moved"];
const cannotAdvance = "final round cannot advance";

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

  // Review was still writing about the old base when the round moved on.
  const late = await s.report(s.rev, " late");
  await s.updateOk(checks);
  for (const token of [old, late])
    expect((await s.pass(token, true)).stderr).toContain("not been told about the new base");
  await s.untouched();

  s.host.sendFails.add(s.rev);
  expect((await s.tell()).exitCode).toBe(1);
  s.host.sendFails.clear();
  expect((await s.pass(late, true)).stderr).toContain("not been told about the new base");

  expectCliOk(await s.tell());
  const seed = sentTexts(s.host, s.rev).at(-1)!;
  expect(seed).toContain(`"baseDiff":"git diff ${B1}..${B2}"`);
  expect(seed).toContain('"finalRound":true');
  for (const token of [old, late])
    expect((await s.pass(token, true)).stderr).toContain("mismatched report");
  await s.untouched();

  const second = await s.report(s.rev, " second base");
  s.live.base = B3;
  expect((await s.pass(second, true)).stderr).toContain("base changed without rescope");
  expectCliOk(await s.as(rescope));
  expect(s.live.baseMoves.at(-1)).toEqual({ from: B2, to: B3, head: H1 });
  expectCliOk(await s.tell());
  const third = await s.report(s.rev, " third base");
  expect((await s.pass(third, true)).stderr).toContain("missing Captain check evidence");
  await s.untouched();
  await s.updateOk(checks);
  expectCliOk(await s.pass(third, true));
  expect(s.round()).toMatchObject({ round: 3, finalRound: true, baseSha: B3 });
});

test("a base that moves before Review is told can be followed again", async () => {
  const s = await finalRound();
  await s.report();
  s.live.base = B2;
  expectCliOk(await s.as(rescope));
  s.live.base = B3;
  expect((await s.tell()).stderr).toContain("base changed without rescope");
  expectCliOk(await s.as(rescope));
  expectCliOk(await s.tell());
  // Review last reported on B1, so the recheck covers everything since then.
  expect(s.round()).toMatchObject({ round: 3, priorBase: B1, baseSha: B3, finalRound: true });
  await s.updateOk(checks);
  expectCliOk(await s.pass(await s.report()));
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
