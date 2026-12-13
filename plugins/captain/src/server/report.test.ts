import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { crewTag } from "../contract/rpc.ts";
import { REPORT_BACKOFF_MS, REPORT_MAX_ATTEMPTS, retryReports } from "./reports.ts";
import {
  captainSession,
  deferred,
  lastCrew,
  parseCliJson as json,
  type CaptainHost,
  type FakeOptions,
} from "../../test/test-host.ts";

type StatusRow = { id: string; state: string; thread: string | null; note: string };

const wakesTo = (host: CaptainHost, captainId: string) =>
  host.sent.filter((m) => m.threadId === captainId);
const taskByKey = (host: CaptainHost, key: string) => host.tasks.tasks.find((e) => e.key === key);
const commentsOn = (host: CaptainHost, key: string) =>
  host.tasks.comments.filter((c) => c.taskId === taskByKey(host, key)?.id);

/** Write a report body to a file the fake bb reads from disk. */
function bodyFile(host: CaptainHost, name: string, body: string): string {
  const dir = join(host.storageRoot, "reports");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

/** A Captain over bb-plugins with two tasks and Implement crew dispatched on the first. */
async function reportHost(options: FakeOptions = {}) {
  const session = await captainSession({
    ...options,
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images", description: "Target branch: main" },
      { key: "BBPLUGINS-2", title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, asJson, dispatch } = session;
  host.setNow(10_000);
  const crew = await dispatch("BBPLUGINS-1");
  host.sent.length = 0;
  const statusRow = async (thread = crew) => {
    const { result, json: body } = await asJson<{ rows: StatusRow[] }>(["status", "--all"]);
    expect(result.exitCode).toBe(0);
    return body.rows.find((row) => row.thread === thread);
  };
  const report = (body = "Final: done", extra: string[] = [], key = "BBPLUGINS-1", thread = crew) =>
    run(["report", key, "--body", body, ...extra], thread);
  const reports = (key = "BBPLUGINS-1") =>
    host.server.store.reportsOfTask(taskByKey(host, key)?.id ?? "");
  const taskWakes = () => wakesTo(host, captainId).filter((m) => m.text.startsWith("[tasks]"));
  const due = () => host.server.store.dueReports(Number.MAX_SAFE_INTEGER, 10)[0];
  const passAt = (at: number) => {
    host.setNow(at);
    return host.server.check.pass();
  };
  const failWake = (extra: string[] = [], at = 20_000) => {
    host.sendFails.add(captainId);
    host.setNow(at);
    return report("Final: done", extra);
  };
  const reportPushes = () =>
    host.pushes.filter(
      (p) =>
        p.method === "notifications.send" &&
        (p.input as { title?: string }).title === "Report not delivered: BBPLUGINS-1",
    );
  const stall = async () => {
    host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
    await passAt(20_000);
    host.setNow(20_000 + 20 * 60_000);
  };
  return {
    ...session,
    crew,
    statusRow,
    report,
    reports,
    taskWakes,
    due,
    passAt,
    failWake,
    reportPushes,
    stall,
  };
}

describe("bb captain report", () => {
  test.each([
    { name: "Final", body: "Final: shipped the seam" },
    { name: "Blocked", body: "Blocked: Choose the attachment path" },
  ])("$name: one comment, one crew_reports row and one wake", async ({ body }) => {
    const { host, captainId, crew, report, reports } = await reportHost();
    host.setNow(20_000);

    const result = await report(body, ["--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const comments = commentsOn(host, "BBPLUGINS-1");
    expect(comments).toEqual([
      expect.objectContaining({
        body,
        authorName: `agent (${crew})`,
        source: "agent",
        threadId: crew,
        // A plain comment: Tasks sends no wake of its own.
        notifyParent: false,
      }),
    ]);
    const commentId = comments[0]?.id;
    expect(json(result.stdout).results[0]).toMatchObject({
      id: "BBPLUGINS-1",
      ok: true,
      state: "reported",
      comment: commentId,
      thread: crew,
      captain: captainId,
      firstLine: body,
      delivery: { state: "delivered" },
    });
    expect(reports()).toEqual([
      expect.objectContaining({
        threadId: crew,
        taskKey: "BBPLUGINS-1",
        commentId,
        firstLine: body,
        notify: true,
        createdAt: 20_000,
        delivery: { state: "delivered" },
      }),
    ]);
    const preset = host.server.store.issueThreadsOf([crew])[0]?.presetName;
    expect(preset).toBeTruthy();
    expect(wakesTo(host, captainId)).toEqual([
      {
        threadId: captainId,
        text: `[tasks] BBPLUGINS-1 ${body} · ${crew} ${preset}`,
        mode: "steer-if-active",
        senderThreadId: crew,
      },
    ]);
  });

  test("a multi-line --body-file posts the whole body; the wake carries its first line", async () => {
    const { host, captainId, run, crew } = await reportHost();
    const body = "\n  Final: tracker seam in\n\nBranch: scott/x\nHead: abc\n";
    const path = bodyFile(host, "final.md", body);

    const result = await run(["report", "BBPLUGINS-1", "--body-file", path], crew);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^BBPLUGINS-1 {2}\S+ {2}reported {2}woke thr_/u);
    expect(commentsOn(host, "BBPLUGINS-1").map((c) => c.body)).toEqual([body]);
    expect(wakesTo(host, captainId).map((m) => m.text)).toEqual([
      expect.stringMatching(
        new RegExp(`^\\[tasks\\] BBPLUGINS-1 Final: tracker seam in · ${crew} `, "u"),
      ),
    ]);
  });

  test("clears the report-due mark: the crew row reads idle, not stalled, and no stall wake follows", async () => {
    const { host, captainId, statusRow, report, passAt, stall } = await reportHost();
    await stall();
    expect((await statusRow())?.state).toBe("stalled");

    expect((await report()).exitCode).toBe(0);
    const row = await statusRow();
    expect(row?.state).toBe("idle");
    expect(row?.note).toMatch(/reported .+ ago/u);
    host.sent.length = 0;
    await passAt(20_000 + 40 * 60_000);
    expect(wakesTo(host, captainId)).toEqual([]);
  });

  test("a failed wake retries on 1, 2, 5, 15, 15 minute backoff, then shows as undeliverable", async () => {
    const { host, captainId, crew, statusRow, reports, due, passAt, failWake, reportPushes } =
      await reportHost();
    host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
    let at = 20_000;

    const first = await failWake(["--json"], at);
    expect(first.exitCode).toBe(0);
    expect(json(first.stdout).results[0]).toMatchObject({
      ok: true,
      delivery: { state: "pending", reason: `thread ${captainId} is busy` },
    });
    expect((await statusRow())?.state).toBe("idle");
    expect(host.server.store.dueReports(at, 10)).toEqual([]);

    for (const [index, wait] of [1, 2, 5, 15, 15].map((m) => m * 60_000).entries()) {
      const sent = index + 1;
      expect(due(), `after send ${sent}`).toMatchObject({
        attempts: sent,
        nextAttemptAt: at + wait,
      });
      await passAt(at + wait - 1);
      expect(due()?.attempts, `before send ${sent + 1}`).toBe(sent);
      at += wait;
      await passAt(at);
    }
    expect(due()).toBeUndefined();
    expect(reports()[0]?.delivery).toMatchObject({
      state: "undeliverable",
      reason: `gave up after ${REPORT_MAX_ATTEMPTS} attempts: thread ${captainId} is busy`,
    });
    const row = await statusRow();
    expect(row).toMatchObject({ state: "undeliverable" });
    expect(row?.note).toContain(`gave up after ${REPORT_MAX_ATTEMPTS} attempts`);
    expect(reportPushes()).toHaveLength(1);

    // Settled: later passes send nothing more.
    host.sendFails.delete(captainId);
    host.sent.length = 0;
    await passAt(at + 60 * 60_000);
    expect(wakesTo(host, captainId)).toEqual([]);
  });

  test("a wake that lands on a retry reads delivered", async () => {
    const { host, captainId, reports, passAt, failWake } = await reportHost();
    await failWake();
    host.sendFails.delete(captainId);
    host.sent.length = 0;

    await passAt(20_000 + 61_000);
    expect(wakesTo(host, captainId)).toHaveLength(1);
    expect(reports()[0]?.delivery).toEqual({ state: "delivered" });
  });

  test("an archived Captain makes the wake undeliverable at once; the command exits 1", async () => {
    const { host, captainId, report } = await reportHost();
    host.updateThread(captainId, { archivedAt: 30_000 });

    const result = await report();
    // The registry still holds it live, so the report posts, then its wake cannot land.
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(`wake undeliverable: parent thread ${captainId} is archived`);
    expect(result.stderr).toContain("do not re-post the report");
  });

  test("refuses Captain, stranger, helper, terminal, unbound/detached crew, and bare Tasks attachments", async () => {
    const { host, captainId, run, dispatch, crew, taskWakes } = await reportHost();
    host.addThread({ id: "thr_stranger" });
    host.addThread({ id: "thr_helper", parentThreadId: captainId, environmentId: "env_mac" });
    const other = await dispatch("BBPLUGINS-2");
    host.attach(taskByKey(host, "BBPLUGINS-2")?.id ?? "", crew, "Implement");

    const cases: [string | undefined, string, string][] = [
      [captainId, "BBPLUGINS-1", `${captainId} is the Plugins Captain; only its crew report`],
      ["thr_stranger", "BBPLUGINS-1", "thr_stranger is not a Captain or one of its crew"],
      ["thr_helper", "BBPLUGINS-1", "thr_helper is not crew of the Plugins Captain"],
      [undefined, "BBPLUGINS-1", "not run from a bb thread"],
      [crew, "BBPLUGINS-2", `${crew} is not crew on BBPLUGINS-2; it works on BBPLUGINS-1`],
      [other, "BBPLUGINS-1", `${other} is not crew on BBPLUGINS-1; it works on BBPLUGINS-2`],
    ];
    for (const [thread, key, reason] of cases) {
      for (const argv of [
        ["report", key, "--body", "Final: done"],
        ["milestone", key, "--body", "halfway"],
      ]) {
        const result = await run(argv, thread);
        const label = `${thread} ${argv.join(" ")}`;
        expect(result.exitCode, label).toBe(1);
        expect(result.stderr, label).toContain(
          argv[0] === "milestone"
            ? reason.replace("only its crew report", "only its crew post milestones")
            : reason,
        );
        expect(result.stderr, label).toContain(`fix: run this from a crew thread bound to ${key}`);
        expect(result.stderr).not.toContain("--captain");
        expect(result.stderr).not.toContain("the Captain thread");
      }
    }
    host.tasks.taskThreads = host.tasks.taskThreads.filter((row) => row.threadId !== crew);
    const detached = await run(["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    expect(detached.exitCode).toBe(1);
    expect(detached.stderr).toContain(`${crew} was detached from BBPLUGINS-1`);
    expect(detached.stderr).toContain("fix: run this from a crew thread bound to BBPLUGINS-1");
    expect(host.tasks.comments).toEqual([]);
    expect(taskWakes()).toEqual([]);
  });
});

describe("bb captain milestone", () => {
  test("posts a plain comment, wakes no one and leaves report-due owed", async () => {
    const { host, run, crew, statusRow, reports, taskWakes, stall } = await reportHost();
    await stall();
    host.sent.length = 0;

    const result = await run(["milestone", "BBPLUGINS-1", "--body", "tests green", "--json"], crew);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(json(result.stdout).results[0]).toMatchObject({
      ok: true,
      state: "posted",
      thread: crew,
    });
    expect(commentsOn(host, "BBPLUGINS-1")).toEqual([
      expect.objectContaining({ body: "tests green", threadId: crew, notifyParent: false }),
    ]);
    expect(taskWakes()).toEqual([]);
    expect(reports()).toEqual([
      expect.objectContaining({ notify: false, delivery: null, firstLine: "tests green" }),
    ]);
    expect((await statusRow())?.state).toBe("stalled");
  });
});

describe("old crew: bb tasks comment --notify-parent", () => {
  test("a report through the old path lands in crew_reports and reads the same status row", async () => {
    const viaOld = await reportHost();
    const viaNew = await reportHost();
    for (const { host, crew } of [viaOld, viaNew]) {
      host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
      host.setNow(20_000);
    }
    viaOld.host.report("BBPLUGINS-1", viaOld.crew, "Final: done");
    expect((await viaNew.report()).exitCode).toBe(0);

    const rows = [];
    for (const ctx of [viaOld, viaNew]) {
      ctx.host.setNow(25_000);
      rows.push({ ...(await ctx.statusRow()), thread: "<crew>" });
      expect(ctx.reports()).toEqual([
        expect.objectContaining({
          threadId: ctx.crew,
          notify: true,
          delivery: { state: "delivered" },
        }),
      ]);
    }
    expect(rows[0]).toEqual(rows[1]);
    expect(rows[0]).toMatchObject({ state: "idle" });
  });

  test("Captain never sends its own wake for a report carried from Tasks", async () => {
    const { host, as, crew, taskWakes, passAt } = await reportHost();
    host.report("BBPLUGINS-1", crew, "Final: done").delivery = { state: "pending" };
    host.setNow(20_000);
    await as(["status", "--all"]);
    await passAt(20_000 + 60 * 60_000);

    expect(taskWakes()).toEqual([]);
    expect(host.server.store.owesReports()).toBe(false);
  });
});

describe("bb captain task", () => {
  test("show --json returns the task, comments with source.threadId, pull requests, attachments and reports", async () => {
    const { host, captainId, run, as, asJson, crew, report } = await reportHost();
    const task = taskByKey(host, "BBPLUGINS-1");
    host.tasks.attachments.set(task?.id ?? "", [{ id: "att_1", fileName: "brief.png" }]);
    host.tasks.pullRequests.set(task?.id ?? "", [
      {
        url: "https://github.com/get-bb/bb-plugins/pull/42",
        number: 42,
        title: "Render PR images",
        state: "open",
        threadIds: [crew],
      },
    ]);
    host.setNow(20_000);
    await run(["milestone", "BBPLUGINS-1", "--body", "halfway"], crew);
    host.setNow(30_000);
    await report("Final: done\n\nmore");

    for (const thread of [captainId, crew]) {
      const { result, json: body } = await asJson<Record<string, unknown>>(
        ["task", "show", "bbplugins-1"],
        thread,
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(body).toMatchObject({
        ok: true,
        task: {
          key: "BBPLUGINS-1",
          title: "Render PR images",
          status: "in_progress",
          description: "Target branch: main",
        },
        attachments: [{ id: "att_1", fileName: "brief.png" }],
        pullRequests: [
          expect.objectContaining({ url: "https://github.com/get-bb/bb-plugins/pull/42" }),
        ],
        comments: [
          expect.objectContaining({ body: "halfway", source: { kind: "agent", threadId: crew } }),
          expect.objectContaining({
            body: "Final: done\n\nmore",
            source: { kind: "agent", threadId: crew },
            attachments: [],
          }),
        ],
        reports: [
          {
            threadId: crew,
            commentId: expect.any(String),
            firstLine: "halfway",
            notify: false,
            createdAt: new Date(20_000).toISOString(),
            delivery: null,
          },
          {
            threadId: crew,
            commentId: expect.any(String),
            firstLine: "Final: done",
            notify: true,
            createdAt: new Date(30_000).toISOString(),
            delivery: { state: "delivered" },
          },
        ],
      });
    }

    const text = await as(["task", "show", "BBPLUGINS-1"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("BBPLUGINS-1  in_progress  Render PR images");
    expect(text.stdout).toContain("Reports (2)");
  });

  test("show refuses a task outside the Captain's repos", async () => {
    const { host, as } = await reportHost();
    host.addTask("OTHER-1", { title: "Elsewhere" });
    const result = await as(["task", "show", "OTHER-1"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("OTHER-1 is not in this Captain's repos");
  });

  test.each(["done", "canceled"])(
    "status %s sets it and posts --reason as a comment",
    async (status) => {
      const { host, captainId, asJson } = await reportHost();
      const { result, json: body } = await asJson([
        "task",
        "status",
        "BBPLUGINS-2",
        status,
        "--reason",
        "superseded by BBPLUGINS-1",
      ]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(body.results[0]).toMatchObject({
        id: "BBPLUGINS-2",
        ok: true,
        state: status,
        status,
        was: "todo",
        reason: "superseded by BBPLUGINS-1",
      });
      expect(taskByKey(host, "BBPLUGINS-2")?.status).toBe(status);
      const label = status === "done" ? "Done" : "Canceled";
      expect(commentsOn(host, "BBPLUGINS-2")).toEqual([
        expect.objectContaining({
          body: `${label}: superseded by BBPLUGINS-1`,
          authorName: "Plugins Captain",
          threadId: captainId,
        }),
      ]);
    },
  );

  test("status refuses other statuses, and crew", async () => {
    const { host, run, as, crew } = await reportHost();
    const bad = await as(["task", "status", "BBPLUGINS-2", "in_review"]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain(
      '"in_review" is not a status this sets; fix: pass done or canceled',
    );
    const fromCrew = await run(["task", "status", "BBPLUGINS-1", "done"], crew);
    expect(fromCrew.exitCode).toBe(1);
    expect(fromCrew.stderr).toContain(`${crew} is crew of the Plugins Captain`);
    expect(taskByKey(host, "BBPLUGINS-1")?.status).toBe("in_progress");
  });

  test("show carries old-path reports and degrades gracefully when pull requests or crew sync fail", async () => {
    const { host, asJson, crew } = await reportHost();
    host.setNow(20_000);
    host.report("BBPLUGINS-1", crew, "Final: via tasks\n\nmore");
    for (const [failing, warning, extra] of [
      ["listTaskPullRequests", "warning: pull requests not read:", { ok: true, pullRequests: [] }],
      ["crewSnapshot", "warning: reports not synced:", {}],
    ] as const) {
      host.tasks.failing.add(failing);
      const { result, json: body } = await asJson(["task", "show", "BBPLUGINS-1"]);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toContain(warning);
      expect(body).toMatchObject({
        ...extra,
        reports: [
          expect.objectContaining({ threadId: crew, notify: true, firstLine: "Final: via tasks" }),
        ],
      });
    }
  });

  test("status posts --reason once, supersedes open ship asks and refreshes crew and since reads", async () => {
    const { host, captainId, as, invalidations } = await reportHost();
    const head = "b".repeat(40);
    host.server.store.openAsk({
      captainId,
      taskKey: "BBPLUGINS-1",
      kind: "ship",
      text: "Ship BBPLUGINS-1: Render PR images",
      detail: `Review passed at ${head}.`,
      options: ["Ship", "Hold"],
      head,
      verdict: "passed",
      askedAt: 15_000,
    });
    const before = invalidations().length;
    for (let i = 0; i < 2; i += 1) {
      expect(
        (await as(["task", "status", "BBPLUGINS-1", "done", "--reason", "landed"])).exitCode,
      ).toBe(0);
    }
    expect(commentsOn(host, "BBPLUGINS-1").filter((c) => c.body === "Done: landed")).toHaveLength(
      1,
    );
    expect(
      host.server.store.openAsksOnTask("BBPLUGINS-1").filter((a) => a.kind === "ship"),
    ).toEqual([]);
    expect(invalidations().slice(before)).toContain(crewTag(captainId));
  });
});

describe("bb captain report: delivery & edge cases", () => {
  test("dispatched crew whose Tasks attach has not landed yet can report", async () => {
    const { host, captainId, run, as } = await captainSession({
      tasksDeadlineMs: 50,
      tasks: [{ key: "BBPLUGINS-1", title: "Render PR images" }],
    });
    host.tasks.attachMode = "hang-unattached";
    await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);
    host.tasks.attachMode = "ok";
    const crew = lastCrew(host);
    expect(host.server.store.crewRole(crew)?.attachedAt).toBeNull();
    expect(host.tasks.taskThreads.some((row) => row.threadId === crew)).toBe(false);

    const result = await run(["report", "BBPLUGINS-1", "--body", "Blocked: need a key"], crew);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(wakesTo(host, captainId).map((m) => m.text)).toEqual([
      `[tasks] BBPLUGINS-1 Blocked: need a key · ${crew}`,
    ]);
  });

  test("an owed wake keeps the check at its busy pace with no live crew", async () => {
    const { host, captainId, crew, passAt, failWake } = await reportHost();
    await failWake();
    host.updateThread(crew, { archivedAt: 21_000 });
    expect((await passAt(20_500)).busy).toBe(true);

    host.sendFails.delete(captainId);
    await passAt(20_000 + REPORT_BACKOFF_MS[0]!);
    expect(host.server.store.owesReports()).toBe(false);
    expect((await host.server.check.pass()).busy).toBe(false);
  });

  test("a sender bb refuses as parent_thread_invalid is resent without a sender", async () => {
    const { host, captainId, crew, report } = await reportHost();
    host.refusedSenders.add(crew);

    expect((await report()).exitCode).toBe(0);
    expect(wakesTo(host, captainId)).toEqual([
      expect.objectContaining({
        text: expect.stringMatching(/^\[tasks\] BBPLUGINS-1 Final: done/u),
      }),
    ]);
    expect(wakesTo(host, captainId)[0]?.senderThreadId).toBeUndefined();
  });

  test("an abort during send 6 writes nothing: the report stays pending, the send uncounted", async () => {
    const { host, due, passAt, failWake } = await reportHost();
    let at = 20_000;
    await failWake([], at);
    for (const delay of REPORT_BACKOFF_MS) await passAt((at += delay));
    const before = due();
    expect(before).toMatchObject({ attempts: 5, delivery: { state: "pending" } });
    host.setNow(before?.nextAttemptAt ?? at);
    const hold = deferred();
    host.threadHolds.get = hold.promise;
    const controller = new AbortController();
    const pushesBefore = host.pushes.length;

    const pending = retryReports(
      { bb: host.bb, store: host.server.store, now: () => before?.nextAttemptAt ?? at },
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(pending).rejects.toThrow();
    host.threadHolds.get = null;
    hold.resolve();

    expect(host.server.store.crewReport(before?.id ?? 0)).toMatchObject({
      attempts: 5,
      delivery: { state: "pending" },
    });
    expect(host.pushes.length).toBe(pushesBefore);
  });

  test.each(["active", "archived", "idle"] as const)(
    "the undeliverable push goes out once with %s crew, on the first send",
    async (state) => {
      const { host, captainId, crew, statusRow, report, passAt, reportPushes } = await reportHost();
      if (state === "archived") host.updateThread(crew, { archivedAt: 15_000 });
      else host.updateThread(crew, { status: state, updatedAt: 20_000 });
      host.updateThread(captainId, { archivedAt: 16_000 });
      host.setNow(20_000);

      expect((await report()).exitCode).toBe(1);
      expect(reportPushes()).toHaveLength(1);
      if (state === "idle") await passAt(25_000);
      else {
        host.updateThread(captainId, { archivedAt: null });
        await host.server.check.pass();
      }
      if (state === "idle") expect((await statusRow())?.state).toBe("undeliverable");
      expect(reportPushes()).toHaveLength(1);
    },
  );
});

describe("bb captain report: files and text", () => {
  test("validates --body-file paths, relative resolution, and blank milestones", async () => {
    const { host, captainId, run, crew } = await reportHost();
    expect((await run(["report", "BBPLUGINS-1", "--body-file", "-"], crew)).stderr).toContain(
      "--body-stdin takes one line only",
    );
    const blank = await run(["milestone", "BBPLUGINS-1", "--body", "  "], crew);
    expect(blank.exitCode).toBe(1);
    expect(blank.stderr).toContain("the milestone is blank; fix: pass --body with one line");
    expect(blank.stderr).not.toContain("write the report");

    const path = bodyFile(host, "final.md", "Final: relative\n");
    const relative = await run(
      ["report", "BBPLUGINS-1", "--body-file", "final.md"],
      crew,
      join(host.storageRoot, "reports"),
    );
    expect(relative.exitCode, relative.stderr).toBe(0);
    expect(wakesTo(host, captainId)[0]?.text).toMatch(/^\[tasks\] BBPLUGINS-1 Final: relative · /u);

    host.updateThread(crew, { environmentId: null });
    const commentsBefore = host.tasks.comments.length;
    const noEnv = await run(["report", "BBPLUGINS-1", "--body-file", path], crew);
    expect(noEnv.exitCode).toBe(1);
    expect(noEnv.stderr).toContain(`${crew} has no environment, so its files cannot be read`);
    expect(host.tasks.comments).toHaveLength(commentsBefore);
  });

  test("a send that lands as the signal aborts is settled, so the Captain gets one wake", async () => {
    const { host, captainId, reports, taskWakes, passAt, failWake } = await reportHost();
    await failWake();
    host.sendFails.delete(captainId);
    const at = 20_000 + 60_000;
    host.setNow(at);
    const controller = new AbortController();
    const threads = host.bb.sdk.threads;
    const bb = {
      ...host.bb,
      sdk: {
        ...host.bb.sdk,
        threads: {
          ...threads,
          send: async (args: Parameters<typeof threads.send>[0]) => {
            const sent = await threads.send(args);
            // A reload lands just as bb takes the message.
            controller.abort();
            return sent;
          },
        },
      },
    };
    await retryReports({ bb, store: host.server.store, now: () => at }, controller.signal).catch(
      () => undefined,
    );
    await passAt(at + 60 * 60_000);
    expect(taskWakes()).toHaveLength(1);
    expect(reports()[0]?.delivery).toEqual({ state: "delivered" });
  });
});

test("maintenance holds a report and a ship answer through reload and resumes each once", async () => {
  const { host, run, as, captainId, failWake, taskWakes, passAt } = await reportHost();
  await failWake();
  host.sendFails.delete(captainId);
  const ask = host.server.store.openAsk({
    captainId,
    taskKey: "BBPLUGINS-1",
    kind: "ship",
    text: "Ship changes?",
    detail: "Ready",
    options: ["Ship", "Hold"],
    head: "b".repeat(40),
    verdict: "passed",
    askedAt: 15000,
  });
  expect((await as(["maintenance", "on", "--reason", "cutover"])).exitCode).toBe(0);
  const before = host.tasks.comments.length;
  expect((await run(["ask", "resolve", ask.id, "--answer", "Ship"])).exitCode).toBe(0);
  await host.reload();
  expect(host.server.store.maintenance()).toMatchObject({
    enabled: true,
    actor: captainId,
    reason: "cutover",
  });
  for (const args of [
    ["status"],
    ["task", "list"],
    ["task", "show", "BBPLUGINS-1"],
    ["ask", "show", ask.id],
  ])
    expect((await as(args)).exitCode).toBe(0);
  await passAt(200000);
  expect(host.server.store.ask(ask.id)).toMatchObject({
    answer: "Ship",
    answerDeliveredAt: null,
    deliveryAttempts: 0,
  });
  expect(host.tasks.comments).toHaveLength(before);
  expect(taskWakes()).toHaveLength(0);
  expect((await as(["maintenance", "off"])).exitCode).toBe(0);
  await passAt(210000);
  await passAt(220000);
  expect(taskWakes()).toHaveLength(1);
  expect(host.tasks.comments.filter((c) => c.body.includes("Answered: Ship"))).toHaveLength(1);
  expect(wakesTo(host, captainId).filter((m) => m.text.includes(ask.id))).toHaveLength(1);
});

async function heldShipAnswer() {
  const session = await captainSession({ tasks: ["BBPLUGINS-1"] });
  const { host, captainId, run, as } = session;
  const ask = host.server.store.openAsk({
    captainId,
    taskKey: "BBPLUGINS-1",
    kind: "ship",
    text: "Ship changes?",
    detail: "Ready",
    options: ["Ship", "Hold"],
    head: "b".repeat(40),
    verdict: "passed",
    askedAt: 15000,
  });
  expect((await as(["maintenance", "on"])).exitCode).toBe(0);
  expect((await run(["ask", "resolve", ask.id, "--answer", "Ship"])).exitCode).toBe(0);
  expect((await as(["maintenance", "off"])).exitCode).toBe(0);
  return { ...session, ask, pass: () => host.server.check.pass() };
}

test("archive waits for the pending answer and held comment", async () => {
  const { host, as, captainId, ask, pass } = await heldShipAnswer();
  expect((await as(["archive"])).stderr).toContain(ask.id);
  host.tasks.failing.add("listComments");
  await pass();
  expect(host.server.store.ask(ask.id)?.answerDeliveredAt).not.toBeNull();
  expect((await as(["archive"])).stderr).toContain(ask.id);
  host.tasks.failing.clear();
  await pass();
  expect((await as(["archive"])).exitCode).toBe(0);
  expect(host.server.store.captain(captainId)?.archivedAt).not.toBeNull();
});

test("missing tasks stop polling and status gives an explicit retry without a second wake", async () => {
  const { host, as, run, ask, captainId, pass } = await heldShipAnswer();
  const removed = host.tasks.tasks.splice(0);
  for (let i = 0; i < 6; i++) await pass();
  expect((await pass()).busy).toBe(false);
  expect((await as(["status"])).stdout).toContain("bb captain ask resolve " + ask.id);
  host.tasks.tasks.push(...removed);
  await pass();
  expect(host.tasks.comments).toHaveLength(0);
  expect((await run(["ask", "resolve", ask.id])).exitCode).toBe(0);
  await pass();
  expect(host.tasks.comments).toHaveLength(1);
  expect(wakesTo(host, captainId).filter((m) => m.text.includes(ask.id))).toHaveLength(1);
});

test("replay keeps an accepted comment through an unavailable list read and never reposts", async () => {
  const { host, pass } = await heldShipAnswer();
  host.tasks.onComment = () => {
    throw new Error("lost acknowledgement");
  };
  await pass();
  expect(host.tasks.comments).toHaveLength(1);
  expect(host.server.store.heldComments()).toHaveLength(1);
  host.tasks.onComment = undefined;
  await host.reload();
  host.tasks.failing.add("listComments");
  await pass();
  expect(host.tasks.comments).toHaveLength(1);
  expect(host.server.store.heldComments()).toHaveLength(1);
  host.tasks.failing.clear();
  await pass();
  expect(host.tasks.comments).toHaveLength(1);
  expect(host.server.store.heldComments()).toEqual([]);
});

test("explicitly dropping an exhausted comment for a deleted task preserves the answer and unblocks archive", async () => {
  const { host, as, ask, pass } = await heldShipAnswer();
  const drop = ["maintenance", "drop-comment", ask.id];
  host.tasks.tasks.splice(0);
  expect((await as(drop)).exitCode).toBe(1);
  for (let i = 0; i < 6; i++) await pass();
  expect((await as(["status"])).stdout).toContain("bb captain " + drop.join(" "));
  expect((await as(["archive"])).stderr).toContain(ask.id);
  const saved = host.server.store.ask(ask.id);
  expect(saved?.answer).toBe("Ship");
  expect((await as(drop)).exitCode).toBe(0);
  expect(host.server.store.ask(ask.id)).toEqual(saved);
  expect((await as(["archive"])).exitCode).toBe(0);
});

test("dropping a comment cannot discard a pending answer wake", async () => {
  const { host, as, run, ask, captainId, pass } = await heldShipAnswer();
  host.tasks.tasks.splice(0);
  host.sendFails.add(captainId);
  for (let i = 0; i < 6; i++) await pass();
  expect((await as(["maintenance", "drop-comment", ask.id])).exitCode).toBe(0);
  expect(host.server.store.ask(ask.id)?.answerDeliveredAt).toBeNull();
  expect((await as(["archive"])).stderr).toContain(ask.id);
  host.sendFails.delete(captainId);
  expect((await run(["ask", "resolve", ask.id])).exitCode).toBe(0);
  expect(wakesTo(host, captainId).filter((m) => m.text.includes(ask.id))).toHaveLength(1);
  expect((await as(["archive"])).exitCode).toBe(0);
});

test("ordinary task status and verdict reasons still post when listComments is unavailable", async () => {
  const { host, as } = await reportHost();
  host.tasks.failing.add("listComments");
  expect(
    (await as(["task", "status", "BBPLUGINS-1", "done", "--reason", "checked"])).exitCode,
  ).toBe(0);
  expect(
    (await as(["verdict", "BBPLUGINS-2", "review", "skipped", "--reason", "Docs only"])).exitCode,
  ).toBe(0);
  expect(host.tasks.comments.map((c) => c.body)).toEqual(
    expect.arrayContaining(["Done: checked", "Verdict: review skipped. Docs only"]),
  );
});
