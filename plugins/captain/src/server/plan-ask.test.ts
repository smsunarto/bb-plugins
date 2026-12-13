import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import { PLAN_MAX_BYTES } from "../contract/ask-answer.ts";
import { planReviewOf } from "./crew.ts";
import { MIGRATIONS } from "./store.ts";
import { addActionColumns } from "./store/action.ts";
import { ensureUnnumberedTables } from "./store/migrations.ts";
import { captainSession, parseCliJson as json, writeDrive } from "../../test/test-host.ts";

const PLAN = "## Plan\n\n1. Add the `plan` kind.\n2. Render it in the banner.\n";
/** A plan that opens with a four-space indented code block, which trimming would break. */
const CODE_PLAN =
  "    bb captain ask --kind plan\n    bb captain ask resolve a1\n\nThen ship it.\n";

async function planHost() {
  const session = await captainSession({ tasks: [{ key: "BBPLUGINS-1", title: "Plan approval" }] });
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
      "BBPLUGINS-1",
      "--plan-file",
      path,
      ...extra,
    );
  const decisionAsk = (title: string, opts: readonly [string, string], ...extra: string[]) =>
    ask(title, "--task", "BBPLUGINS-1", "--option", opts[0], "--option", opts[1], ...extra);
  const resolveAsUser = (id: string, answer: string, ...extra: string[]) =>
    host.runCli(["ask", "resolve", id, "--answer", answer, ...extra]);
  return { ...session, file, planCmd, openPlan, decisionAsk, resolveAsUser };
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

  test("refuses a missing, empty or oversize plan file, and bad flag combinations", async () => {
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
      [
        "oversize file",
        openPlan(file("big.md", "x".repeat(PLAN_MAX_BYTES + 1))),
        `the plan is ${PLAN_MAX_BYTES + 1} bytes; a plan ask's plan is at most ${PLAN_MAX_BYTES}`,
        "shorten the plan; link longer notes from a Drive file",
      ],
      ["no file", planCmd("--task", "BBPLUGINS-1"), ...needsPlan],
      [
        "--option",
        openPlan(path, "--option", "Ship it", "--option", "Later"),
        "a plan ask's answers are always Approve, Request changes, Hold",
        "drop --option",
      ],
      [
        "--detail",
        planCmd("--task", "BBPLUGINS-1", "--detail", "inline"),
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
    const { host, captainId, file, openPlan, resolveAsUser } = await planHost();
    await openPlan(file("plan.md", PLAN));

    const bare = await resolveAsUser("a1", "Request changes");
    const feedback = "Split the store change into its own commit.";
    const resolved = await resolveAsUser("a1", "Request changes", "--feedback", feedback);

    expect(bare.exitCode).toBe(1);
    expect(bare.stderr).toContain("say what to change");
    expect(resolved.exitCode).toBe(0);
    expect(host.server.store.ask("a1")).toMatchObject({
      answer: "Request changes",
      feedback,
      answeredBy: "user",
    });
    expect(host.sent).toEqual([
      {
        threadId: captainId,
        text: `[captain] a1 answered "Request changes" · BBPLUGINS-1 Approve the plan for plan asks\n\nFeedback:\n${feedback}`,
        mode: "steer-if-active",
      },
    ]);
    expect(
      host.tasks.comments.filter((c) => c.body.startsWith("Answered:")).map((c) => c.body),
    ).toEqual([`Answered: Request changes (a1)\n\n${feedback}`]);
  });

  test("a failed send is retried with the stored feedback, even when the rerun gives none", async () => {
    const { host, captainId, file, openPlan, resolveAsUser } = await planHost();
    await openPlan(file("plan.md", PLAN));
    host.sendFails.add(captainId);
    await resolveAsUser("a1", "Request changes", "--feedback", "Keep the old regex path.");
    host.sendFails.delete(captainId);

    const retried = await resolveAsUser("a1", "Request changes");
    expect(retried.exitCode).toBe(0);
    expect(host.sent.at(-1)?.text).toContain("Feedback:\nKeep the old regex path.");
  });

  test("Approve and Hold take no feedback; other words and the Captain's own first answer are refused", async () => {
    const { host, captainId, as, file, openPlan, resolveAsUser } = await planHost();
    await openPlan(file("plan.md", PLAN));

    for (const [res, expected] of [
      [
        await resolveAsUser("a1", "Looks fine"),
        "a1 is a plan ask; its answers are Approve, Request changes, Hold",
      ],
      [
        await resolveAsUser("a1", "Approve", "--feedback", "nice"),
        "only Request changes takes feedback",
      ],
      [
        await as(["ask", "resolve", "a1", "--answer", "Approve"]),
        "a1 is a plan ask; only the user approves a plan or asks for changes",
      ],
    ] as const)
      expect(res.stderr).toContain(expected);

    expect((await resolveAsUser("a1", "Approve")).exitCode).toBe(0);
    expect(host.sent).toEqual([
      {
        threadId: captainId,
        text: '[captain] a1 answered "Approve" · BBPLUGINS-1 Approve the plan for plan asks',
        mode: "steer-if-active",
      },
    ]);
  });

  test("feedback on a decision ask is refused", async () => {
    const { decisionAsk, resolveAsUser } = await planHost();
    await decisionAsk("Pick an account", ["Studio", "Personal"], "--detail", "Seats.");
    const result = await resolveAsUser("a1", "Studio", "--feedback", "why not");
    expect(result.stderr).toContain("a1 is a decision ask; only a plan ask takes feedback");
  });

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
    const insertAsk = (id: string, kind: string, at: number) => () =>
      db
        .prepare(
          "INSERT INTO asks (id, captain_id, kind, text, detail, asked_at) VALUES (?, 'thr_c', ?, 'Approve', 'p', ?)",
        )
        .run(id, kind, at);
    const before = columnsOf();
    expect(insertAsk("a2", "plan", 2)).toThrow(/CHECK constraint failed/u);

    ensureUnnumberedTables(db as never);
    ensureUnnumberedTables(db as never);

    // BBP-269's steps columns and BBP-281's dismissal are added after it.
    expect(columnsOf()).toEqual([...before, "feedback", "steps", "step_progress", "dismissed_at"]);
    expect(db.prepare("SELECT id, kind, link_url, option_details FROM asks").all()).toEqual([
      { id: "a1", kind: "decision", link_url: "https://x.dev", option_details: '[null,"why"]' },
    ]);
    insertAsk("a2", "plan", 2)();
    expect(insertAsk("a3", "other", 3)).toThrow(/CHECK constraint failed/u);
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

  async function blockedCrewWithPlan(plan: string) {
    const { host, captainId, dispatch } = await planHost();
    const crewId = await dispatch("BBPLUGINS-1");
    host.updateThread(crewId, { status: "active", hasPendingInteraction: true });
    host.interactions.set(crewId, [planReview(crewId, plan)]);
    const { items } = (await host.callRpc("crew", { captainId })) as { items: { plan?: string }[] };
    return { crewId, items };
  }

  test("shows its plan on the blocked row, which still opens the thread's own form", async () => {
    const { crewId, items } = await blockedCrewWithPlan(PLAN);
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
    const { crewId, items } = await blockedCrewWithPlan(CODE_PLAN);
    expect(planReviewOf(planReview(crewId, CODE_PLAN))).toBe(CODE_PLAN);
    expect(items[0]?.plan).toBe(CODE_PLAN);
  });

  test("reads only a plan subject, and cuts a long plan at a line", () => {
    for (const invalid of [
      planReview("thr_x", 42),
      planReview("thr_x", "   "),
      { payload: { kind: "approval", subject: { kind: "command", plan: "x" } } },
    ])
      expect(planReviewOf(invalid)).toBeNull();
    const line = `${"é".repeat(99)}\n`;
    const long = planReviewOf(planReview("thr_x", line.repeat(2_000))) ?? "";
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(PLAN_MAX_BYTES + 64);
    expect(long).toMatch(/é\n\n\*The rest of the plan is in the thread's form\.\*$/u);
  });
});
