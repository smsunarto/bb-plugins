import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import { PLAN_MAX_BYTES } from "../contract/plan.ts";
import { planReviewOf } from "./crew.ts";
import { MIGRATIONS } from "./store.ts";
import { addActionColumns } from "./store/action.ts";
import { ensureUnnumberedTables } from "./store/migrations.ts";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";

const run = (host: CaptainHost, argv: string[], threadId?: string) =>
  host.harness.behavior.runCli(argv, threadId === undefined ? {} : { threadId });

type Json = {
  ok: boolean;
  results: Record<string, unknown>[];
  blockers: { reason: string; fix: string }[];
};
const json = (stdout: string) => JSON.parse(stdout) as Json;

const PLAN = "## Plan\n\n1. Add the `plan` kind.\n2. Render it in the banner.\n";
/** A plan that opens with a four-space indented code block, which trimming would break. */
const CODE_PLAN =
  "    bb captain ask --kind plan\n    bb captain ask resolve a1\n\nThen ship it.\n";

async function planHost() {
  const host = await captainHost();
  const captainId = await newCaptain(host);
  host.addTask("BBPLUGINS-1", { title: "Plan approval" });
  host.pushes.length = 0;
  const dir = join(host.storageRoot, "plans");
  mkdirSync(dir, { recursive: true });
  /** A plan file on the calling machine with `content`. */
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const as = (argv: string[]) => run(host, argv, captainId);
  const openPlan = (path: string, ...extra: string[]) =>
    as([
      "ask",
      "--kind",
      "plan",
      "Approve the plan for plan asks",
      "--task",
      "BBPLUGINS-1",
      "--plan-file",
      path,
      "--json",
      ...extra,
    ]);
  return { host, captainId, as, file, openPlan };
}

describe("bb captain ask --kind plan", () => {
  test("opens a plan ask with the Markdown plan as its detail and the fixed answers", async () => {
    const { host, captainId, file, openPlan } = await planHost();
    const result = await openPlan(file("plan.md", PLAN));

    expect(result.exitCode).toBe(0);
    expect(json(result.stdout).results[0]).toMatchObject({
      id: "a1",
      state: "open",
      kind: "plan",
      task: "BBPLUGINS-1",
      options: ["Approve", "Request changes", "Hold"],
    });
    expect(host.server.store.asksOf(captainId)).toEqual([
      expect.objectContaining({
        kind: "plan",
        text: "Approve the plan for plan asks",
        detail: PLAN,
        options: ["Approve", "Request changes", "Hold"],
      }),
    ]);
    expect(host.tasks.comments.find((c) => c.body.startsWith("Asked:"))?.body).toBe(
      `Asked: Approve the plan for plan asks (a1)\n\n1. Approve\n2. Request changes\n3. Hold\n\n${PLAN}`,
    );
    // No tip: a plan ask's answers are fixed, so option advice has nothing to say.
    expect(result.stdout).not.toContain("tip:");
  });

  test("keeps the plan's Markdown exactly, so a leading indented code block stays code", async () => {
    const { host, captainId, file, openPlan } = await planHost();
    const result = await openPlan(file("code.md", CODE_PLAN));

    expect(result.exitCode).toBe(0);
    expect(host.server.store.asksOf(captainId)[0]?.detail).toBe(CODE_PLAN);
    // The queue the banner reads carries the same bytes.
    const { items } = (await host.callRpc("asks", { captainId })) as {
      items: { id: string; detail?: string }[];
    };
    expect(items.find((item) => item.id === "a1")?.detail).toBe(CODE_PLAN);
    // A rerun with the same file matches it as written: no "ignored" note.
    const rerun = await openPlan(file("code-again.md", CODE_PLAN));
    expect(rerun.stdout).not.toContain("was ignored");
  });

  test("counts the plan's bytes as given: 65,536 is accepted, one more is refused", async () => {
    const { host, captainId, file, openPlan } = await planHost();
    const atLimit = "x".repeat(PLAN_MAX_BYTES);

    const accepted = await openPlan(file("at-limit.md", atLimit));
    host.server.store.answerAsk("a1", "Hold", "user", 1);
    const refused = await openPlan(file("over-limit.md", `${atLimit}\n`));

    expect(accepted.exitCode).toBe(0);
    expect(host.server.store.asksOf(captainId)[0]?.detail).toBe(atLimit);
    expect(json(refused.stdout).blockers).toEqual([
      {
        reason: `the plan is ${PLAN_MAX_BYTES + 1} bytes; a plan ask's plan is at most ${PLAN_MAX_BYTES}`,
        fix: "shorten the plan; link longer notes from a Drive file",
      },
    ]);
  });

  test("refuses a missing, empty or oversize plan file", async () => {
    const { host, captainId, file, openPlan } = await planHost();

    const missing = await openPlan(join(host.storageRoot, "plans", "nope.md"));
    const empty = await openPlan(file("empty.md", "  \n\n"));
    const oversize = await openPlan(file("big.md", "x".repeat(PLAN_MAX_BYTES + 1)));
    const noFile = await run(
      host,
      ["ask", "--kind", "plan", "Approve the plan", "--task", "BBPLUGINS-1", "--json"],
      captainId,
    );

    expect(json(missing.stdout).blockers[0]?.reason).toMatch(/^could not read .*nope\.md/u);
    expect(json(empty.stdout).blockers).toEqual([
      {
        reason: "a plan ask needs its plan",
        fix: "pass --plan-file <path> to a Markdown file that is not empty",
      },
    ]);
    expect(json(oversize.stdout).blockers).toEqual([
      {
        reason: `the plan is ${PLAN_MAX_BYTES + 1} bytes; a plan ask's plan is at most ${PLAN_MAX_BYTES}`,
        fix: "shorten the plan; link longer notes from a Drive file",
      },
    ]);
    expect(json(noFile.stdout).blockers.map((b) => b.reason)).toEqual([
      "a plan ask needs its plan",
    ]);
    expect(host.server.store.asksOf(captainId)).toEqual([]);
  });

  test("refuses --option, --detail, a missing task, and --plan-file on another kind", async () => {
    const { host, captainId, as, file, openPlan } = await planHost();
    const path = file("plan.md", PLAN);

    const withOption = await openPlan(path, "--option", "Ship it", "--option", "Later");
    const withDetail = await as([
      "ask",
      "--kind",
      "plan",
      "Approve the plan",
      "--task",
      "BBPLUGINS-1",
      "--detail",
      "inline",
      "--json",
    ]);
    const noTask = await as([
      "ask",
      "--kind",
      "plan",
      "Approve the plan",
      "--plan-file",
      path,
      "--json",
    ]);
    const decision = await as([
      "ask",
      "Pick one",
      "--task",
      "BBPLUGINS-1",
      "--option",
      "A",
      "--option",
      "B",
      "--plan-file",
      path,
      "--json",
    ]);

    expect(json(withOption.stdout).blockers).toEqual([
      {
        reason: "a plan ask's answers are always Approve, Request changes, Hold",
        fix: "drop --option",
      },
    ]);
    expect(json(withDetail.stdout).blockers).toEqual([
      {
        reason: "a plan ask's detail is its plan",
        fix: "pass the plan as Markdown with --plan-file <path>, and drop --detail and --detail-file",
      },
    ]);
    expect(json(noTask.stdout).blockers).toEqual([
      { reason: "a plan ask needs its task", fix: "pass --task <key>" },
    ]);
    expect(json(decision.stdout).blockers).toEqual([
      { reason: "--plan-file opens a plan ask", fix: "add --kind plan, or pass --detail-file" },
    ]);
    expect(host.server.store.asksOf(captainId)).toEqual([]);
  });

  test("a rerun keeps the open ask and its plan, and says a changed plan was ignored", async () => {
    const { host, captainId, file, openPlan } = await planHost();
    await openPlan(file("plan.md", PLAN));
    const again = await openPlan(file("plan2.md", `${PLAN}3. More.\n`));

    expect(json(again.stdout).results[0]).toMatchObject({ id: "a1", state: "exists" });
    expect(again.stderr).toContain(
      "note: a1 is already open, so it keeps its plan; the new plan file was ignored",
    );
    expect(host.server.store.asksOf(captainId)).toHaveLength(1);
  });
});

describe("answering a plan ask", () => {
  test("Request changes needs feedback; it reaches the Captain and the task with the answer", async () => {
    const { host, captainId, file, openPlan } = await planHost();
    await openPlan(file("plan.md", PLAN));

    const bare = await run(host, ["ask", "resolve", "a1", "--answer", "Request changes"]);
    const resolved = await run(host, [
      "ask",
      "resolve",
      "a1",
      "--answer",
      "Request changes",
      "--feedback",
      "Split the store change into its own commit.",
    ]);

    expect(bare.exitCode).toBe(1);
    expect(bare.stderr).toContain("say what to change");
    expect(resolved.exitCode).toBe(0);
    expect(host.server.store.ask("a1")).toMatchObject({
      answer: "Request changes",
      feedback: "Split the store change into its own commit.",
      answeredBy: "user",
    });
    expect(host.sent).toEqual([
      {
        threadId: captainId,
        text: '[captain] a1 answered "Request changes" · BBPLUGINS-1 Approve the plan for plan asks\n\nFeedback:\nSplit the store change into its own commit.',
        mode: "steer-if-active",
      },
    ]);
    expect(
      host.tasks.comments.filter((c) => c.body.startsWith("Answered:")).map((c) => c.body),
    ).toEqual(["Answered: Request changes (a1)\n\nSplit the store change into its own commit."]);
  });

  test("a failed send is retried with the stored feedback, even when the rerun gives none", async () => {
    const { host, captainId, file, openPlan } = await planHost();
    await openPlan(file("plan.md", PLAN));
    host.sendFails.add(captainId);
    await run(host, [
      "ask",
      "resolve",
      "a1",
      "--answer",
      "Request changes",
      "--feedback",
      "Keep the old regex path.",
    ]);
    host.sendFails.delete(captainId);

    const retried = await run(host, ["ask", "resolve", "a1", "--answer", "Request changes"]);

    expect(retried.exitCode).toBe(0);
    expect(host.sent.at(-1)?.text).toContain("Feedback:\nKeep the old regex path.");
  });

  test("Approve and Hold take no feedback; other words and the Captain's own first answer are refused", async () => {
    const { host, captainId, as, file, openPlan } = await planHost();
    await openPlan(file("plan.md", PLAN));

    const typed = await run(host, ["ask", "resolve", "a1", "--answer", "Looks fine"]);
    const approveWithNote = await run(host, [
      "ask",
      "resolve",
      "a1",
      "--answer",
      "Approve",
      "--feedback",
      "nice",
    ]);
    const byCaptain = await as(["ask", "resolve", "a1", "--answer", "Approve"]);
    const approved = await run(host, ["ask", "resolve", "a1", "--answer", "Approve"]);

    expect(typed.stderr).toContain(
      "a1 is a plan ask; its answers are Approve, Request changes, Hold",
    );
    expect(approveWithNote.stderr).toContain("only Request changes takes feedback");
    expect(byCaptain.stderr).toContain(
      "a1 is a plan ask; only the user approves a plan or asks for changes",
    );
    expect(approved.exitCode).toBe(0);
    expect(host.sent).toEqual([
      {
        threadId: captainId,
        text: '[captain] a1 answered "Approve" · BBPLUGINS-1 Approve the plan for plan asks',
        mode: "steer-if-active",
      },
    ]);
  });

  test("feedback on a decision ask is refused", async () => {
    const { host, as } = await planHost();
    await as([
      "ask",
      "Pick an account",
      "--task",
      "BBPLUGINS-1",
      "--option",
      "Studio",
      "--option",
      "Personal",
      "--detail",
      "Seats.",
    ]);
    const result = await run(host, [
      "ask",
      "resolve",
      "a1",
      "--answer",
      "Studio",
      "--feedback",
      "why not",
    ]);
    expect(result.stderr).toContain("a1 is a decision ask; only a plan ask takes feedback");
  });

  test("a legacy decision named like a plan keeps its own options and answers", async () => {
    const { host, captainId, as } = await planHost();
    const opened = await as([
      "ask",
      "Approve the plan · Board drag reorder",
      "--task",
      "BBPLUGINS-1",
      "--option",
      "Approve",
      "--option",
      "Revise",
      "--detail",
      "1. Drag.\n2. Drop.",
      "--json",
    ]);
    const answered = await as(["ask", "resolve", "a1", "--answer", "Revise"]);

    expect(json(opened.stdout).results[0]).toMatchObject({
      kind: "decision",
      options: ["Approve", "Revise"],
    });
    expect(answered.exitCode).toBe(0);
    expect(host.sent.at(-1)).toMatchObject({
      threadId: captainId,
      text: '[captain] a1 answered "Revise" · BBPLUGINS-1 Approve the plan · Board drag reorder',
    });
  });
});

describe("an asks table from before plan asks", () => {
  test("is rebuilt once to take the plan kind, keeping every row, column and later answer", () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS) db.exec(statement);
    // The table as an installed Captain has it: the old CHECK, and the columns added since.
    addActionColumns(db as never, "asks");
    db.exec("ALTER TABLE asks ADD COLUMN option_details TEXT");
    db.prepare(
      `INSERT INTO asks (id, captain_id, task_key, kind, text, detail, options, asked_at, link_url, option_details)
       VALUES ('a1', 'thr_c', 'K-1', 'decision', 'Pick', 'd', '["A","B"]', 1, 'https://x.dev', '[null,"why"]')`,
    ).run();
    const columnsOf = () =>
      db
        .prepare<[], { name: string }>("PRAGMA table_info(asks)")
        .all()
        .map(({ name }) => name);
    const before = columnsOf();
    const plan = () =>
      db
        .prepare(
          "INSERT INTO asks (id, captain_id, kind, text, detail, asked_at) VALUES ('a2', 'thr_c', 'plan', 'Approve', 'p', 2)",
        )
        .run();
    expect(plan).toThrow(/CHECK constraint failed/u);

    ensureUnnumberedTables(db as never);
    ensureUnnumberedTables(db as never);

    // BBP-269's steps columns and BBP-281's dismissal are added after it.
    expect(columnsOf()).toEqual([...before, "feedback", "steps", "step_progress", "dismissed_at"]);
    expect(db.prepare("SELECT id, kind, link_url, option_details FROM asks").all()).toEqual([
      { id: "a1", kind: "decision", link_url: "https://x.dev", option_details: '[null,"why"]' },
    ]);
    plan();
    expect(() =>
      db
        .prepare(
          "INSERT INTO asks (id, captain_id, kind, text, detail, asked_at) VALUES ('a3', 'thr_c', 'other', 'x', 'p', 3)",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/u);
  });
});

describe("a crew thread's plan-mode request", () => {
  /** bb's pending plan-mode approval, as `interactions.list` returns it. */
  const planReview = (threadId: string, plan: unknown) => ({
    id: "pint_plan",
    threadId,
    status: "pending",
    createdAt: 2_000,
    origin: { kind: "provider", providerId: "claude-code", providerRequestId: "r1" },
    payload: {
      kind: "approval",
      reason: null,
      subject: { kind: "plan", itemId: "i1", plan, planFilePath: null },
    },
  });

  test("shows its plan on the blocked row, which still opens the thread's own form", async () => {
    const { host, captainId, as } = await planHost();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread.stdout).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "active", hasPendingInteraction: true });
    host.interactions.set(crewId, [planReview(crewId, PLAN)]);

    const { items } = (await host.callRpc("crew", { captainId })) as { items: unknown[] };

    expect(items).toEqual([
      expect.objectContaining({
        kind: "blocked",
        key: "blocked:pint_plan",
        threadId: crewId,
        interactionKind: "approval",
        role: "Implement",
        task: "BBPLUGINS-1",
        plan: PLAN,
      }),
    ]);
  });

  test("keeps the plan's Markdown exactly, so a leading indented code block stays code", async () => {
    const { host, captainId, as } = await planHost();
    const thread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const crewId = String(json(thread.stdout).results[0]?.["thread"]);
    host.updateThread(crewId, { status: "active", hasPendingInteraction: true });
    host.interactions.set(crewId, [planReview(crewId, CODE_PLAN)]);

    const { items } = (await host.callRpc("crew", { captainId })) as { items: { plan?: string }[] };

    expect(planReviewOf(planReview(crewId, CODE_PLAN))).toBe(CODE_PLAN);
    expect(items[0]?.plan).toBe(CODE_PLAN);
  });

  test("reads only a plan subject, and cuts a long plan at a line", () => {
    expect(planReviewOf(planReview("thr_x", 42))).toBeNull();
    expect(planReviewOf(planReview("thr_x", "   "))).toBeNull();
    expect(
      planReviewOf({ payload: { kind: "approval", subject: { kind: "command", plan: "x" } } }),
    ).toBeNull();
    const line = `${"é".repeat(99)}\n`;
    const long = planReviewOf(planReview("thr_x", line.repeat(2_000))) ?? "";
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(PLAN_MAX_BYTES + 64);
    expect(long).toMatch(/é\n\n\*The rest of the plan is in the thread's form\.\*$/u);
  });
});
