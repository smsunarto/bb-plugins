import { expect, test } from "vite-plus/test";
import { checks, finding, H1, H2, key, setup } from "../../test/review-round.ts";
import { expectCliOk, sentTexts } from "../../test/test-host.ts";

const H3 = "e".repeat(40);
test("duplicate rescope and unreported intermediate heads keep the reviewed delta", async () => {
  const s = await setup();
  await s.report();
  const base = s.live.base;
  s.live.head = H2;
  s.live.base = "d".repeat(40);
  const rescope = ["round", "rescope", key, "--reason", "rebase"];
  expectCliOk(await s.as(rescope));
  const pinned = s.round();
  await s.host.reload();
  expectCliOk(await s.as(rescope));
  expect(s.round()).toEqual(pinned);
  expectCliOk(await s.tell());
  s.live.head = H3;
  expectCliOk(await s.tell());
  expect(s.round()).toMatchObject({ priorSha: H1, priorBase: base, currentSha: H3 });
  expect(sentTexts(s.host, s.rev).at(-1)).toContain(
    "git range-diff " + base + ".." + H1 + " " + s.live.base + ".." + H3,
  );
});

test("conflicting duplicate findings reject the whole patch", async () => {
  const s = await setup();
  const before = s.round();
  const result = await s.update({
    ...checks,
    finalRound: true,
    findings: [finding("F1"), { ...finding("F1"), severity: "low", blocker: false }],
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("duplicate finding F1");
  await s.host.reload();
  expect(s.round()).toEqual(before);
});
