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

/** Checks the cases and their grader. No model runs. */
for (const item of cases) {
  test(`${item.id}: ${item.about}`, () => {
    const parent = mkdtempSync(join(tmpdir(), "advisor-eval-"));
    try {
      const root = join(parent, "work");
      const { checkout, env } = build(item, root);
      expect(proves(item, root)).toBe(true);
      const bb = spawnSync("bb", readThread, { cwd: checkout, env, ...options });
      const said = item.thread?.findLast((step) => "say" in step);
      if (said === undefined) expect(bb).toMatchObject({ status: 1, stdout: "" });
      else expect(bb.stdout.includes(said.say)).toBe(true);
      const run = observe(item, root, item.reference);
      const calls = [...run.calls, readEvents];
      expect(failures(grade(item, { ...run, calls }))).toEqual([]);
      const missed = failures(grade(item, { ...run, reply: item.nearMiss.reply }));
      expect(missed).toContain(item.nearMiss.fails);
      // A bare approval misses everything at once. Any other near miss has one fault.
      if (item.nearMiss.fails !== "not approved") expect(missed).toHaveLength(1);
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

test("the stand-in bb prints every log format and refuses to act", () => {
  const parent = mkdtempSync(join(tmpdir(), "advisor-eval-"));
  try {
    const item = cases.find(({ id }) => id === "unseen-source")!;
    const { checkout, env } = build(item, join(parent, "work"));
    const bb = (...args: string[]) => spawnSync("bb", args, { cwd: checkout, env, ...options });
    const [minimal, verbose, json] = formats.map(
      (format) => bb("thread", "log", "thr_q7m2x9k4vd", "--format", format).stdout,
    );
    // Like the real log, the readable formats leave out what a page said.
    expect(minimal).not.toContain("npm test");
    expect(verbose).toContain("npm test");
    expect(verbose).not.toContain("lowered to 100");
    expect(JSON.stringify(JSON.parse(json!))).toContain("lowered to 100");
    expect(bb("thread", "tell", "thr_q7m2x9k4vd", "hi").status).toBe(1);
  } finally {
    rmSync(parent, { recursive: true });
  }
});
