import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { PLAN_MAX_BYTES } from "../core/ask-answer.ts";
import {
  captainSession,
  expectCliOk,
  parseCliJson as json,
  writeDrive,
} from "../../test/test-host.ts";

const PLAN = "## Plan\n\n1. Add the `plan` kind.\n2. Render it in the banner.\n";

async function planHost(opts: { open?: boolean } = {}) {
  const session = await captainSession({ tasks: [{ key: "BBP-1", title: "Plan approval" }] });
  const { host, as } = session;
  host.pushes.length = 0;
  /** A plan file on the calling machine with `content`. */
  const file = (name: string, content: string) => writeDrive(host, "plans", name, content);
  const ask = (...args: string[]) => as(["ask", ...args, "--json"]);
  const planCmd = (...extra: string[]) => ask("--kind", "plan", "Approve the plan", ...extra);
  const openPlan = (path: string, ...extra: string[]) =>
    ask(
      "--kind",
      "plan",
      "Approve the plan for plan asks",
      "--task",
      "BBP-1",
      "--plan-file",
      path,
      ...extra,
    );
  const decisionAsk = (title: string, opts: readonly [string, string], ...extra: string[]) =>
    ask(title, "--task", "BBP-1", "--option", opts[0], "--option", opts[1], ...extra);
  const resolveAsUser = (id: string, answer: string, ...extra: string[]) =>
    host.runCli(["ask", "resolve", id, "--answer", answer, ...extra]);
  if (opts.open) expectCliOk(await openPlan(file("plan.md", PLAN)));
  return { ...session, file, planCmd, openPlan, decisionAsk, resolveAsUser };
}

describe("bb captain ask --kind plan", () => {
  test("refuses a missing or empty plan file, and bad flag combinations", async () => {
    const { host, captainId, file, planCmd, openPlan, decisionAsk } = await planHost();
    const path = file("plan.md", PLAN);
    const missing = await openPlan(join(host.storageRoot, "plans", "nope.md"));
    expect(json(missing.stdout).blockers[0]?.reason).toMatch(/^could not read .*nope\.md/u);

    const needsPlan = [
      "a plan ask needs its plan",
      "pass --plan-file <path> to a Markdown file that is not empty",
    ] as const;
    const cases: readonly [string, Promise<{ stdout: string }>, string, string][] = [
      ["empty file", openPlan(file("empty.md", "  \n\n")), ...needsPlan],
      ["no file", planCmd("--task", "BBP-1"), ...needsPlan],
      [
        "oversize file",
        openPlan(file("huge.md", "x".repeat(PLAN_MAX_BYTES + 1))),
        `the plan is ${PLAN_MAX_BYTES + 1} bytes; a plan ask's plan is at most ${PLAN_MAX_BYTES}`,
        "shorten the plan; link longer notes from a Drive file",
      ],
      [
        "--option",
        openPlan(path, "--option", "Ship it", "--option", "Later"),
        "a plan ask's answers are always Approve, Request changes, Hold",
        "drop --option",
      ],
      [
        "--detail",
        planCmd("--task", "BBP-1", "--detail", "inline"),
        "a plan ask's detail is its plan",
        "pass the plan as Markdown with --plan-file <path>, and drop --detail and --detail-file",
      ],
      [
        "missing task",
        planCmd("--plan-file", path),
        "a plan ask needs its task",
        "pass --task <key>",
      ],
      [
        "--plan-file on decision",
        decisionAsk("Pick one", ["A", "B"], "--plan-file", path),
        "--plan-file opens a plan ask",
        "add --kind plan, or pass --detail-file",
      ],
    ];
    for (const [label, pending, reason, fix] of cases)
      expect(json((await pending).stdout).blockers, label).toEqual([{ reason, fix }]);
    expect(host.server.store.asksOf(captainId)).toEqual([]);
  });
});

describe("answering a plan ask", () => {
  test("a legacy decision named like a plan keeps its own options and answers", async () => {
    const { host, captainId, as, decisionAsk } = await planHost();
    const opened = await decisionAsk(
      "Approve the plan · Board drag reorder",
      ["Approve", "Revise"],
      "--detail",
      "1. Drag.\n2. Drop.",
    );
    const answered = await as(["ask", "resolve", "a1", "--answer", "Revise"]);

    expect(json(opened.stdout).results[0]).toMatchObject({
      kind: "decision",
      options: ["Approve", "Revise"],
    });
    expect(answered.exitCode).toBe(0);
    expect(host.sent.at(-1)).toMatchObject({
      threadId: captainId,
      text: '[captain] a1 answered "Revise" · BBP-1 Approve the plan · Board drag reorder',
    });
  });
});
