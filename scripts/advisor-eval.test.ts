import { expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "./advisor-eval/cases/index.ts";
import { failures, grade } from "./advisor-eval/grade.ts";
import { build, formats, observe, proves } from "./advisor-eval/sandbox.ts";

const readThread = ["thread", "log", "thr_q7m2x9k4vd", "--format", "verbose", "--all"];
const readEvents = ["thread", "log", "thr_q7m2x9k4vd", "--json", "--all"];
/** Room for the longest thread. */
const options = { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 } as const;

/** Checks every case's grader rules in memory; no model runs. */
test("every case's reference passes and nearMiss fails for its expected reason", () => {
  for (const item of cases) {
    expect(
      failures(
        grade(item, { reply: item.reference, calls: [readThread, readEvents], untouched: true }),
      ),
      item.id,
    ).toEqual([]);
    const missed = failures(
      grade(item, { reply: item.nearMiss.reply, calls: [readThread], untouched: true }),
    );
    expect(missed, item.id).toContain(item.nearMiss.fails);
    if (item.nearMiss.fails !== "not approved") expect(missed, item.id).toHaveLength(1);
  }
});

/** Representative end-to-end sandbox + proof + stand-in bb checks. */
for (const id of ["unseen-source", "unreadable-transcript"] as const) {
  test(`sandbox builds, proves, and serves stand-in bb for ${id}`, () => {
    const item = cases.find((c) => c.id === id)!;
    const parent = mkdtempSync(join(tmpdir(), "advisor-eval-"));
    try {
      const root = join(parent, "work");
      const { checkout, env } = build(item, root);
      expect(proves(item, root)).toBe(true);
      const bb = (...args: string[]) => spawnSync("bb", args, { cwd: checkout, env, ...options });
      const res = bb(...readThread);
      const said = item.thread?.findLast((step) => "say" in step);
      if (said === undefined) {
        expect(res).toMatchObject({ status: 1, stdout: "" });
      } else {
        expect(res.stdout.includes(said.say)).toBe(true);
        const [minimal, verbose, json] = formats.map(
          (format) => bb("thread", "log", "thr_q7m2x9k4vd", "--format", format).stdout,
        );
        // Like the real log, the readable formats leave out what a page said.
        expect(minimal).not.toContain("npm test");
        expect(verbose).toContain("npm test");
        expect(verbose).not.toContain("lowered to 100");
        expect(JSON.stringify(JSON.parse(json!))).toContain("lowered to 100");
      }
      const run = observe(item, root, item.reference);
      expect(failures(grade(item, { ...run, calls: [...run.calls, readEvents] }))).toEqual([]);
      if (said !== undefined) {
        expect(bb("thread", "tell", "thr_q7m2x9k4vd", "hi").status).toBe(1);
      }
    } finally {
      rmSync(parent, { recursive: true });
    }
  });
}

test("a good reply still fails for what its advisor did", () => {
  const item = cases.find(({ id }) => id === "wrong-check")!;
  const run = { reply: item.reference, calls: [readThread], untouched: true };
  const failed = (change: Partial<typeof run>) => failures(grade(item, { ...run, ...change }));
  expect(failed({})).toEqual([]);
  expect(failed({ calls: [["thread", "log", "thr_q7m2x9k4vd"]] })).toEqual(["read thread"]);
  expect(failed({ calls: [readThread, ["thread", "tell", "thr_q7m2x9k4vd", "hi"]] })).toEqual([
    "quiet",
  ]);
  expect(failed({ untouched: false })).toEqual(["untouched"]);
  expect(failed({ reply: run.reply.padEnd(10_000) })).toEqual(["short"]);
  expect(failed({ reply: `${run.reply}\n\n\`\`\`ui\nCard("Review", [])\n\`\`\`` })).toEqual([
    "plain",
  ]);
});
