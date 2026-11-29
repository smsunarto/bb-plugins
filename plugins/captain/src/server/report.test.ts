import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { crewTag, sinceTag } from "../contract/rpc.ts";
import { REPORT_BACKOFF_MS, REPORT_MAX_ATTEMPTS, retryReports } from "./reports.ts";
import {
  captainHost,
  newCaptain,
  type CaptainHost,
  type FakeOptions,
} from "../../test/test-host.ts";

const run = (host: CaptainHost, argv: string[], threadId?: string) =>
  host.harness.behavior.runCli(argv, threadId === undefined ? {} : { threadId });

type Json = {
  ok: boolean;
  results: Record<string, unknown>[];
  blockers?: { reason: string; fix: string }[];
};
const json = (stdout: string) => JSON.parse(stdout) as Json;

type StatusRow = { id: string; state: string; thread: string | null; note: string };

/** A Captain over bb-plugins with two tasks and Implement crew dispatched on the first. */
async function reportHost(options: FakeOptions = {}) {
  const host = await captainHost(options);
  const captainId = await newCaptain(host);
  host.addTask("BBPLUGINS-1", { title: "Render PR images", description: "Target branch: main" });
  host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
  const as = (argv: string[]) => run(host, argv, captainId);
  host.setNow(10_000);
  const crew = await dispatch(as, "BBPLUGINS-1");
  host.sent.length = 0;
  return { host, captainId, as, crew };
}

async function dispatch(as: (argv: string[]) => ReturnType<typeof run>, key: string) {
  const result = await as(["dispatch", key, "--role", "Implement", "--json"]);
  if (result.exitCode !== 0) throw new Error(`dispatch failed: ${result.stdout}${result.stderr}`);
  return String(json(result.stdout).results[0]?.["thread"]);
}

/** Write a report body to a file the fake bb reads from disk. */
function bodyFile(host: CaptainHost, name: string, body: string): string {
  const dir = join(host.storageRoot, "reports");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

const wakesTo = (host: CaptainHost, captainId: string) =>
  host.sent.filter((message) => message.threadId === captainId);

const commentsOn = (host: CaptainHost, key: string) => {
  const task = host.tasks.tasks.find((entry) => entry.key === key);
  return host.tasks.comments.filter((comment) => comment.taskId === task?.id);
};

async function statusRow(host: CaptainHost, captainId: string, thread: string) {
  const result = await run(host, ["status", "--all", "--json"], captainId);
  expect(result.exitCode).toBe(0);
  const rows = (JSON.parse(result.stdout) as { rows: StatusRow[] }).rows;
  return rows.find((row) => row.thread === thread);
}

describe("bb captain report", () => {
  test.each([
    { name: "Final", body: "Final: shipped the seam" },
    { name: "Blocked", body: "Blocked: Choose the attachment path" },
  ])("$name: one comment, one crew_reports row and one wake", async ({ body }) => {
    const { host, captainId, crew } = await reportHost();
    host.setNow(20_000);

    const result = await run(host, ["report", "BBPLUGINS-1", "--body", body, "--json"], crew);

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
    const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-1");
    expect(host.server.store.reportsOfTask(task?.id ?? "")).toEqual([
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
    const { host, captainId, crew } = await reportHost();
    const body = "\n  Final: tracker seam in\n\nBranch: scott/x\nHead: abc\n";
    const path = bodyFile(host, "final.md", body);

    const result = await run(host, ["report", "BBPLUGINS-1", "--body-file", path], crew);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^BBPLUGINS-1 {2}\S+ {2}reported {2}woke thr_/u);
    expect(commentsOn(host, "BBPLUGINS-1").map((comment) => comment.body)).toEqual([body]);
    expect(wakesTo(host, captainId).map((message) => message.text)).toEqual([
      expect.stringMatching(
        new RegExp(`^\\[tasks\\] BBPLUGINS-1 Final: tracker seam in · ${crew} `, "u"),
      ),
    ]);
  });

  test("clears the report-due mark: the crew row reads idle, not stalled, and no stall wake follows", async () => {
    const { host, captainId, crew } = await reportHost();
    host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
    host.setNow(20_000);
    await host.server.check.pass();
    host.setNow(20_000 + 20 * 60_000);
    expect((await statusRow(host, captainId, crew))?.state).toBe("stalled");

    const result = await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    expect(result.exitCode, result.stderr).toBe(0);

    const row = await statusRow(host, captainId, crew);
    expect(row?.state).toBe("idle");
    expect(row?.note).toMatch(/reported .+ ago/u);
    host.sent.length = 0;
    host.setNow(20_000 + 40 * 60_000);
    await host.server.check.pass();
    expect(wakesTo(host, captainId)).toEqual([]);
  });

  test("a failed wake retries with backoff from the check, then shows as undeliverable", async () => {
    const { host, captainId, crew } = await reportHost();
    host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
    host.sendFails.add(captainId);
    host.setNow(20_000);

    const first = await run(
      host,
      ["report", "BBPLUGINS-1", "--body", "Final: done", "--json"],
      crew,
    );
    expect(first.exitCode).toBe(0);
    expect(json(first.stdout).results[0]).toMatchObject({
      ok: true,
      delivery: { state: "pending", reason: `thread ${captainId} is busy` },
    });
    expect((await statusRow(host, captainId, crew))?.state).toBe("idle");

    // Not due yet: the first retry waits a minute.
    await host.server.check.pass();
    expect(host.server.store.dueReports(20_000, 10)).toEqual([]);
    const attempts = () => host.server.store.dueReports(Number.MAX_SAFE_INTEGER, 10)[0]?.attempts;
    expect(attempts()).toBe(1);

    let at = 20_000;
    for (let attempt = 2; attempt <= REPORT_MAX_ATTEMPTS; attempt += 1) {
      at += 16 * 60_000;
      host.setNow(at);
      await host.server.check.pass();
    }
    const row = await statusRow(host, captainId, crew);
    expect(row).toMatchObject({ state: "undeliverable" });
    expect(row?.note).toContain(`gave up after ${REPORT_MAX_ATTEMPTS} attempts`);
    expect(host.pushes).toContainEqual({
      method: "notifications.send",
      input: expect.objectContaining({ title: "Report not delivered: BBPLUGINS-1" }),
    });

    // Settled: later passes send nothing more.
    host.sendFails.delete(captainId);
    host.sent.length = 0;
    host.setNow(at + 60 * 60_000);
    await host.server.check.pass();
    expect(wakesTo(host, captainId)).toEqual([]);
  });

  test("a wake that lands on a retry reads delivered", async () => {
    const { host, captainId, crew } = await reportHost();
    host.sendFails.add(captainId);
    host.setNow(20_000);
    await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    host.sendFails.delete(captainId);
    host.sent.length = 0;

    host.setNow(20_000 + 61_000);
    await host.server.check.pass();

    expect(wakesTo(host, captainId)).toHaveLength(1);
    const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-1");
    expect(host.server.store.reportsOfTask(task?.id ?? "")[0]?.delivery).toEqual({
      state: "delivered",
    });
  });

  test("an archived Captain makes the wake undeliverable at once; the command exits 1", async () => {
    const { host, captainId, crew } = await reportHost();
    host.updateThread(captainId, { archivedAt: 30_000 });

    const result = await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);

    // The registry still holds it live, so the report posts, then its wake cannot land.
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(`wake undeliverable: parent thread ${captainId} is archived`);
    expect(result.stderr).toContain("do not re-post the report");
  });

  test("refuses the Captain, a stranger, the terminal, and crew on a task it is not bound to", async () => {
    const { host, captainId, as, crew } = await reportHost();
    host.addThread({ id: "thr_stranger" });
    const other = await dispatch(as, "BBPLUGINS-2");

    const cases: [string | undefined, string, string][] = [
      [captainId, "BBPLUGINS-1", `${captainId} is the Plugins Captain; only its crew report`],
      ["thr_stranger", "BBPLUGINS-1", "thr_stranger is not a Captain or one of its crew"],
      [undefined, "BBPLUGINS-1", "not run from a bb thread"],
      [crew, "BBPLUGINS-2", `${crew} is not crew on BBPLUGINS-2; it works on BBPLUGINS-1`],
      [other, "BBPLUGINS-1", `${other} is not crew on BBPLUGINS-1; it works on BBPLUGINS-2`],
    ];
    for (const [thread, key, reason] of cases) {
      for (const argv of [
        ["report", key, "--body", "Final: done"],
        ["milestone", key, "--body", "halfway"],
      ]) {
        const result = await run(host, argv, thread);
        expect(result.exitCode, `${thread} ${argv.join(" ")}`).toBe(1);
        expect(result.stderr, `${thread} ${argv.join(" ")}`).toContain(
          argv[0] === "milestone"
            ? reason.replace("only its crew report", "only its crew post milestones")
            : reason,
        );
        expect(result.stderr, `${thread} ${argv.join(" ")}`).toContain(
          `fix: run this from a crew thread bound to ${key}`,
        );
        expect(result.stderr).not.toContain("--captain");
        expect(result.stderr).not.toContain("the Captain thread");
      }
    }
    expect(host.tasks.comments).toEqual([]);
    expect(host.sent.filter((message) => message.text.startsWith("[tasks]"))).toEqual([]);
  });

  test("--attach is not an option; files stay on bb tasks comment --attach", async () => {
    const { host, crew } = await reportHost();
    const result = await run(
      host,
      ["report", "BBPLUGINS-1", "--body", "Final: done", "--attach", "/tmp/x.png"],
      crew,
    );
    expect(result.exitCode).not.toBe(0);
    for (const command of ["report", "milestone"]) {
      const help = await run(host, [command, "--help"]);
      expect(help.stdout).toContain(
        "To attach files, use bb tasks attachment add <key-or-comment-id> --file <path>.",
      );
    }
  });
});

describe("bb captain milestone", () => {
  test("posts a plain comment, wakes no one and leaves report-due owed", async () => {
    const { host, captainId, crew } = await reportHost();
    host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
    host.setNow(20_000);
    await host.server.check.pass();
    host.setNow(20_000 + 20 * 60_000);
    host.sent.length = 0;

    const result = await run(
      host,
      ["milestone", "BBPLUGINS-1", "--body", "tests green", "--json"],
      crew,
    );

    expect(result.exitCode, result.stderr).toBe(0);
    expect(json(result.stdout).results[0]).toMatchObject({
      ok: true,
      state: "posted",
      thread: crew,
    });
    expect(commentsOn(host, "BBPLUGINS-1")).toEqual([
      expect.objectContaining({ body: "tests green", threadId: crew, notifyParent: false }),
    ]);
    expect(
      wakesTo(host, captainId).filter((message) => message.text.startsWith("[tasks]")),
    ).toEqual([]);
    const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-1");
    expect(host.server.store.reportsOfTask(task?.id ?? "")).toEqual([
      expect.objectContaining({ notify: false, delivery: null, firstLine: "tests green" }),
    ]);
    expect((await statusRow(host, captainId, crew))?.state).toBe("stalled");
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
    const posted = await run(
      viaNew.host,
      ["report", "BBPLUGINS-1", "--body", "Final: done"],
      viaNew.crew,
    );
    expect(posted.exitCode, posted.stderr).toBe(0);

    const rows = [];
    for (const { host, captainId, crew } of [viaOld, viaNew]) {
      host.setNow(25_000);
      const row = await statusRow(host, captainId, crew);
      rows.push({ ...row, thread: "<crew>" });
      const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-1");
      expect(host.server.store.reportsOfTask(task?.id ?? "")).toEqual([
        expect.objectContaining({ threadId: crew, notify: true, delivery: { state: "delivered" } }),
      ]);
    }
    expect(rows[0]).toEqual(rows[1]);
    expect(rows[0]).toMatchObject({ state: "idle" });
  });

  test("Captain never sends its own wake for a report carried from Tasks", async () => {
    const { host, captainId, crew } = await reportHost();
    const comment = host.report("BBPLUGINS-1", crew, "Final: done");
    comment.delivery = { state: "pending" };
    host.setNow(20_000);
    await run(host, ["status", "--all"], captainId);
    host.setNow(20_000 + 60 * 60_000);
    await host.server.check.pass();

    expect(
      wakesTo(host, captainId).filter((message) => message.text.startsWith("[tasks]")),
    ).toEqual([]);
    expect(host.server.store.owesReports()).toBe(false);
  });
});

describe("bb captain task", () => {
  test("show --json returns the task, comments with source.threadId, pull requests, attachments and reports", async () => {
    const { host, captainId, crew } = await reportHost();
    const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-1");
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
    await run(host, ["milestone", "BBPLUGINS-1", "--body", "halfway"], crew);
    host.setNow(30_000);
    await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done\n\nmore"], crew);

    for (const thread of [captainId, crew]) {
      const result = await run(host, ["task", "show", "bbplugins-1", "--json"], thread);
      expect(result.exitCode, result.stderr).toBe(0);
      const body = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(body).toMatchObject({
        ok: true,
        task: { key: "BBPLUGINS-1", title: "Render PR images", status: "in_progress" },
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
      expect(body["task"]).toMatchObject({ description: "Target branch: main" });
    }

    const text = await run(host, ["task", "show", "BBPLUGINS-1"], captainId);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("BBPLUGINS-1  in_progress  Render PR images");
    expect(text.stdout).toContain("Reports (2)");
  });

  test("show refuses a task outside the Captain's repos", async () => {
    const { host, captainId } = await reportHost();
    host.addTask("OTHER-1", { title: "Elsewhere" });
    const result = await run(host, ["task", "show", "OTHER-1"], captainId);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("OTHER-1 is not in this Captain's repos");
  });

  test.each(["done", "canceled"])(
    "status %s sets it and posts --reason as a comment",
    async (status) => {
      const { host, captainId } = await reportHost();
      const result = await run(
        host,
        [
          "task",
          "status",
          "BBPLUGINS-2",
          status,
          "--reason",
          "superseded by BBPLUGINS-1",
          "--json",
        ],
        captainId,
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(json(result.stdout).results[0]).toMatchObject({
        id: "BBPLUGINS-2",
        ok: true,
        state: status,
        status,
        was: "todo",
        reason: "superseded by BBPLUGINS-1",
      });
      expect(host.tasks.tasks.find((task) => task.key === "BBPLUGINS-2")?.status).toBe(status);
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
    const { host, captainId, crew } = await reportHost();
    const bad = await run(host, ["task", "status", "BBPLUGINS-2", "in_review"], captainId);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain(
      '"in_review" is not a status this sets; fix: pass done or canceled',
    );

    const fromCrew = await run(host, ["task", "status", "BBPLUGINS-1", "done"], crew);
    expect(fromCrew.exitCode).toBe(1);
    expect(fromCrew.stderr).toContain(`${crew} is crew of the Plugins Captain`);
    expect(host.tasks.tasks.find((task) => task.key === "BBPLUGINS-1")?.status).toBe("in_progress");
  });

  test("task --help lists show and status, and no attachment command", async () => {
    const { host } = await reportHost();
    const help = await run(host, ["task", "--help"]);
    const out = `${help.stdout ?? ""}${help.stderr ?? ""}`;
    expect(help.exitCode).toBe(0);
    expect(out).toContain("task show");
    expect(out).toContain("task status");
    expect(out).not.toContain("attachment");
  });
});

describe("bb captain report: who is bound (round 1)", () => {
  test("a bare Tasks attachment grants nothing: crew on BBPLUGINS-1 cannot report on BBPLUGINS-2", async () => {
    const { host, captainId, crew } = await reportHost();
    const task2 = host.tasks.tasks.find((task) => task.key === "BBPLUGINS-2");
    // As `bb tasks attach BBPLUGINS-2` from the crew thread would.
    host.attach(task2?.id ?? "", crew, "Implement");

    const result = await run(host, ["report", "BBPLUGINS-2", "--body", "Final: spoofed"], crew);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`${crew} is not crew on BBPLUGINS-2; it works on BBPLUGINS-1`);
    expect(commentsOn(host, "BBPLUGINS-2")).toEqual([]);
    expect(wakesTo(host, captainId)).toEqual([]);
  });

  test("dispatched crew whose Tasks attach has not landed yet can report", async () => {
    const host = await captainHost({ tasksDeadlineMs: 50 });
    const captainId = await newCaptain(host);
    host.addTask("BBPLUGINS-1", { title: "Render PR images" });
    host.tasks.attachMode = "hang-unattached";
    await run(host, ["dispatch", "BBPLUGINS-1", "--role", "Implement"], captainId);
    host.tasks.attachMode = "ok";
    const crew = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    expect(host.server.store.crewRole(crew)?.attachedAt).toBeNull();
    expect(host.tasks.taskThreads.some((row) => row.threadId === crew)).toBe(false);

    const result = await run(
      host,
      ["report", "BBPLUGINS-1", "--body", "Blocked: need a key"],
      crew,
    );

    expect(result.exitCode, result.stderr).toBe(0);
    expect(wakesTo(host, captainId).map((message) => message.text)).toEqual([
      `[tasks] BBPLUGINS-1 Blocked: need a key · ${crew}`,
    ]);
  });

  test("crew detached from its task in Tasks is refused", async () => {
    const { host, crew } = await reportHost();
    // As `bb tasks detach` would.
    host.tasks.taskThreads = host.tasks.taskThreads.filter((row) => row.threadId !== crew);

    const result = await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`${crew} was detached from BBPLUGINS-1`);
    expect(result.stderr).toContain("fix: run this from a crew thread bound to BBPLUGINS-1");
  });

  test("a Captain child that is not crew is refused", async () => {
    const { host, captainId } = await reportHost();
    host.addThread({ id: "thr_helper", parentThreadId: captainId, environmentId: "env_mac" });

    const result = await run(
      host,
      ["report", "BBPLUGINS-1", "--body", "Final: done"],
      "thr_helper",
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("thr_helper is not crew of the Plugins Captain");
  });
});

describe("bb captain report: delivery (round 1)", () => {
  const due = (host: CaptainHost) => host.server.store.dueReports(Number.MAX_SAFE_INTEGER, 10)[0];

  test("failed sends retry on the 1, 2, 5, 15 minute backoff, then 15 again", async () => {
    const { host, captainId, crew } = await reportHost();
    host.sendFails.add(captainId);
    const minute = 60_000;
    let at = 20_000;
    host.setNow(at);
    await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    // Waits after sends 1 to 5; send 6 gives up.
    const waits = [1, 2, 5, 15, 15].map((minutes) => minutes * minute);
    for (const [index, wait] of waits.entries()) {
      const sent = index + 1;
      expect(due(host), `after send ${sent}`).toMatchObject({
        attempts: sent,
        nextAttemptAt: at + wait,
      });
      // A pass a moment early sends nothing.
      host.setNow(at + wait - 1);
      await host.server.check.pass();
      expect(due(host)?.attempts, `before send ${sent + 1}`).toBe(sent);
      at += wait;
      host.setNow(at);
      await host.server.check.pass();
    }
    expect(due(host)).toBeUndefined();
    const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-1");
    expect(host.server.store.reportsOfTask(task?.id ?? "")[0]?.delivery).toMatchObject({
      state: "undeliverable",
      reason: `gave up after ${REPORT_MAX_ATTEMPTS} attempts: thread ${captainId} is busy`,
    });
  });

  test("an owed wake keeps the check at its busy pace with no live crew", async () => {
    const { host, captainId, crew } = await reportHost();
    host.sendFails.add(captainId);
    host.setNow(20_000);
    await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    host.updateThread(crew, { archivedAt: 21_000 });

    host.setNow(20_500);
    expect((await host.server.check.pass()).busy).toBe(true);

    host.sendFails.delete(captainId);
    host.setNow(20_000 + REPORT_BACKOFF_MS[0]!);
    await host.server.check.pass();
    expect(host.server.store.owesReports()).toBe(false);
    expect((await host.server.check.pass()).busy).toBe(false);
  });

  test("a sender bb refuses as parent_thread_invalid is resent without a sender", async () => {
    const { host, captainId, crew } = await reportHost();
    host.refusedSenders.add(crew);

    const result = await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(wakesTo(host, captainId)).toEqual([
      expect.objectContaining({
        text: expect.stringMatching(/^\[tasks\] BBPLUGINS-1 Final: done/u),
      }),
    ]);
    expect(wakesTo(host, captainId)[0]?.senderThreadId).toBeUndefined();
  });

  test("an abort during send 6 writes nothing: the report stays pending, the send uncounted", async () => {
    const { host, captainId, crew } = await reportHost();
    host.sendFails.add(captainId);
    let at = 20_000;
    host.setNow(at);
    await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    for (const delay of REPORT_BACKOFF_MS) {
      at += delay;
      host.setNow(at);
      await host.server.check.pass();
    }
    const before = due(host);
    expect(before).toMatchObject({ attempts: 5, delivery: { state: "pending" } });
    host.setNow(before?.nextAttemptAt ?? at);
    let release = () => {};
    host.threadHolds.get = new Promise<void>((resolve) => {
      release = resolve;
    });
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
    release();

    const after = host.server.store.crewReport(before?.id ?? 0);
    expect(after).toMatchObject({ attempts: 5, delivery: { state: "pending" } });
    expect(host.pushes.length).toBe(pushesBefore);
  });

  test.each(["active", "archived"])(
    "the undeliverable push goes out with %s crew, on the first send",
    async (state) => {
      const { host, captainId, crew } = await reportHost();
      if (state === "active") host.updateThread(crew, { status: "active" });
      else host.updateThread(crew, { archivedAt: 15_000 });
      // A Captain bb reads as archived makes the first send undeliverable.
      host.updateThread(captainId, { archivedAt: 16_000 });

      const result = await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);

      expect(result.exitCode).toBe(1);
      expect(host.pushes).toContainEqual({
        method: "notifications.send",
        input: expect.objectContaining({ title: "Report not delivered: BBPLUGINS-1" }),
      });
      // Once only: the check's own push for undeliverable rows finds it claimed.
      host.updateThread(captainId, { archivedAt: null });
      await host.server.check.pass();
      expect(
        host.pushes.filter(
          (push) =>
            push.method === "notifications.send" &&
            (push.input as { title?: string }).title === "Report not delivered: BBPLUGINS-1",
        ),
      ).toHaveLength(1);
    },
  );
});

describe("bb captain report: files and text (round 1)", () => {
  test("a thread with no environment is refused rather than reading the server's disk", async () => {
    const { host, crew } = await reportHost();
    host.updateThread(crew, { environmentId: null });
    const path = bodyFile(host, "final.md", "Final: done");

    const result = await run(host, ["report", "BBPLUGINS-1", "--body-file", path], crew);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`${crew} has no environment, so its files cannot be read`);
    expect(host.tasks.comments).toEqual([]);
  });

  test("a relative --body-file resolves against the caller's working directory", async () => {
    const { host, captainId, crew } = await reportHost();
    bodyFile(host, "final.md", "Final: relative\n");
    const result = await host.harness.behavior.runCli(
      ["report", "BBPLUGINS-1", "--body-file", "final.md"],
      { threadId: crew, cwd: join(host.storageRoot, "reports") },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(wakesTo(host, captainId)[0]?.text).toMatch(/^\[tasks\] BBPLUGINS-1 Final: relative · /u);
  });

  test("--body-file - is refused with the stdin flag to use", async () => {
    const { host, crew } = await reportHost();
    const result = await run(host, ["report", "BBPLUGINS-1", "--body-file", "-"], crew);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--body-stdin takes one line only");
  });

  test("a blank milestone is refused in milestone words", async () => {
    const { host, crew } = await reportHost();
    const result = await run(host, ["milestone", "BBPLUGINS-1", "--body", "  "], crew);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("the milestone is blank; fix: pass --body with one line");
    expect(result.stderr).not.toContain("write the report");
  });
});

describe("bb captain task (round 1)", () => {
  test("show carries an old-path report at once and fills its first line from the comment", async () => {
    const { host, captainId, crew } = await reportHost();
    host.setNow(20_000);
    host.report("BBPLUGINS-1", crew, "Final: via tasks\n\nmore");

    const result = await run(host, ["task", "show", "BBPLUGINS-1", "--json"], captainId);

    expect(result.exitCode, result.stderr).toBe(0);
    const { reports } = JSON.parse(result.stdout) as { reports: Record<string, unknown>[] };
    expect(reports).toEqual([
      expect.objectContaining({ threadId: crew, notify: true, firstLine: "Final: via tasks" }),
    ]);
  });

  test("show warns when pull requests cannot be read, and still prints the task", async () => {
    const { host, captainId } = await reportHost();
    host.tasks.failing.add("listTaskPullRequests");
    const result = await run(host, ["task", "show", "BBPLUGINS-1", "--json"], captainId);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("warning: pull requests not read:");
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, pullRequests: [] });
  });

  test("status posts --reason once, supersedes open ship asks and refreshes crew and since reads", async () => {
    const { host, captainId } = await reportHost();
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
    const before = host.rpcInvalidations().length;

    for (let index = 0; index < 2; index += 1) {
      const result = await run(
        host,
        ["task", "status", "BBPLUGINS-1", "done", "--reason", "landed"],
        captainId,
      );
      expect(result.exitCode, result.stderr).toBe(0);
    }

    expect(commentsOn(host, "BBPLUGINS-1").filter((c) => c.body === "Done: landed")).toHaveLength(
      1,
    );
    expect(
      host.server.store.openAsksOnTask("BBPLUGINS-1").filter((a) => a.kind === "ship"),
    ).toEqual([]);
    const tags = host.rpcInvalidations().slice(before).flat();
    expect(tags).toContain(crewTag(captainId));
    expect(tags).toContain(sinceTag(captainId));
  });
});

describe("round 2", () => {
  test("task show still shows the stored reports, with a warning, when the crew sync fails", async () => {
    const { host, captainId, crew } = await reportHost();
    await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    host.tasks.failing.add("crewSnapshot");

    const result = await run(host, ["task", "show", "BBPLUGINS-1", "--json"], captainId);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain("warning: reports not synced:");
    const { reports } = JSON.parse(result.stdout) as { reports: Record<string, unknown>[] };
    expect(reports).toEqual([
      expect.objectContaining({ threadId: crew, firstLine: "Final: done" }),
    ]);
  });

  test("a send that lands as the signal aborts is settled, so the Captain gets one wake", async () => {
    const { host, captainId, crew } = await reportHost();
    host.sendFails.add(captainId);
    host.setNow(20_000);
    await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    host.sendFails.delete(captainId);
    const at = 20_000 + 60_000;
    host.setNow(at);
    const controller = new AbortController();
    const threads = host.bb.sdk.threads;
    const send = (args: Parameters<typeof threads.send>[0]) => threads.send(args);
    const wrappedThreads = new Proxy(threads, {
      get: (target, key, receiver) =>
        key === "send"
          ? async (args: Parameters<typeof threads.send>[0]) => {
              const sent = await send(args);
              // A reload lands just as bb takes the message.
              controller.abort();
              return sent;
            }
          : Reflect.get(target, key, receiver),
    });
    const sdk = new Proxy(host.bb.sdk, {
      get: (target, key, receiver) =>
        key === "threads" ? wrappedThreads : Reflect.get(target, key, receiver),
    });
    const bb = new Proxy(host.bb, {
      get: (target, key, receiver) => (key === "sdk" ? sdk : Reflect.get(target, key, receiver)),
    });

    await retryReports({ bb, store: host.server.store, now: () => at }, controller.signal).catch(
      () => undefined,
    );
    host.setNow(at + 60 * 60_000);
    await host.server.check.pass();

    const wakes = wakesTo(host, captainId).filter((message) => message.text.startsWith("[tasks]"));
    expect(wakes).toHaveLength(1);
    const task = host.tasks.tasks.find((entry) => entry.key === "BBPLUGINS-1");
    expect(host.server.store.reportsOfTask(task?.id ?? "")[0]?.delivery).toEqual({
      state: "delivered",
    });
  });

  test("an undeliverable report from idle crew pushes once: the check's read finds it claimed", async () => {
    const { host, captainId, crew } = await reportHost();
    host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
    host.updateThread(captainId, { archivedAt: 16_000 });
    host.setNow(20_000);

    const result = await run(host, ["report", "BBPLUGINS-1", "--body", "Final: done"], crew);
    expect(result.exitCode).toBe(1);
    host.setNow(25_000);
    await host.server.check.pass();
    // The check reads the idle crew's row and sees it undeliverable.
    expect((await statusRow(host, captainId, crew))?.state).toBe("undeliverable");

    const pushed = host.pushes.filter(
      (push) =>
        push.method === "notifications.send" &&
        (push.input as { title?: string }).title === "Report not delivered: BBPLUGINS-1",
    );
    expect(pushed).toHaveLength(1);
  });
});
