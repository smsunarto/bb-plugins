import { setup as reviewPair, key as reviewKey } from "../../test/review-round.ts";
import { NOTICE } from "./store.ts";
import { join } from "node:path";
import { issuesTables } from "./store/issues.ts";
import { describe, expect, test, vi } from "vitest";
import { crewTag } from "../contract/rpc.ts";
import { REPORT_BACKOFF_MS, REPORT_MAX_ATTEMPTS, retryReports } from "./reports.ts";
import {
  attachPr,
  captainSession,
  deferred,
  expectCliOk,
  expectCliRefused,
  expectOne as only,
  firstResult,
  lastCrew,
  openStoredAsk,
  runPasses,
  sentTexts,
  sentTo,
  sleep,
  writeDrive,
  type CaptainHost,
  type FakeOptions,
} from "../../test/test-host.ts";

type StatusRow = { id: string; state: string; thread: string | null; note: string };
type CliRes = { exitCode: number; stdout: string; stderr: string };

const askWakes = (h: CaptainHost, id: string, askId: string) =>
  sentTo(h, id).filter((m) => !m.text.startsWith("[tasks]") && m.text.includes(askId));
const taskOf = (h: CaptainHost, key: string) => h.tasks.tasks.find((e) => e.key === key);
const commentsOn = (h: CaptainHost, key: string) =>
  h.tasks.comments.filter((c) => c.taskId === taskOf(h, key)?.id);
const expectOne = (list: unknown[], match: Record<string, unknown>) =>
  expect(only(list)).toMatchObject(match);
const ok = async (pending: Promise<CliRes>) => expectCliOk(await pending);
const fail = async (pending: Promise<CliRes>, ...errs: string[]) =>
  expectCliRefused(await pending, ...errs);
const openShipAsk = (h: CaptainHost, captainId: string, text = "Ship changes?", detail = "Ready") =>
  openStoredAsk(h.server.store, captainId, {
    text,
    detail,
    head: "b".repeat(40),
    verdict: "passed",
    askedAt: 15_000,
  });

/** A Captain over bb-plugins with two tasks and Implement crew dispatched on the first. */
async function reportHost(options: FakeOptions = {}) {
  const s = await captainSession({
    ...options,
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images", description: "Target branch: main" },
      { key: "BBPLUGINS-2", title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, as, asJson, dispatch } = s;
  const { store } = host.server;
  host.setNow(10_000);
  const crew = await dispatch("BBPLUGINS-1");
  host.sent.length = 0;
  const passAt = (at: number) => (host.setNow(at), host.server.check.pass());
  const report = (body = "Final: done", extra: string[] = [], key = "BBPLUGINS-1", thread = crew) =>
    run(["report", key, "--body", body, ...extra], thread);
  const okJson = async <T = { results: Record<string, unknown>[]; [k: string]: unknown }>(
    argv: string[],
    thread = captainId,
  ) => {
    const { result, json: body } = await asJson<T>(argv, thread);
    expectCliOk(result);
    return { result, body };
  };
  return Object.assign(s, {
    crew,
    store,
    tasks: host.tasks,
    report,
    okJson,
    passAt,
    milestone: (body: string, extra: string[] = [], key = "BBPLUGINS-1", thread = crew) =>
      run(["milestone", key, "--body", body, ...extra], thread),
    taskStatus: (key: string, status: string, reason?: string) =>
      as(["task", "status", key, status, ...(reason ? ["--reason", reason] : [])]),
    statusRow: async (thread = crew) =>
      (await okJson<{ rows: StatusRow[] }>(["status", "--all"])).body.rows.find(
        (r) => r.thread === thread,
      ),
    reports: (key = "BBPLUGINS-1") => host.server.store.reportsOfTask(taskOf(host, key)?.id ?? ""),
    wakes: () => sentTo(host, captainId),
    taskWakes: () => sentTo(host, captainId).filter((m) => m.text.startsWith("[tasks]")),
    due: () => host.server.store.dueReports(Number.MAX_SAFE_INTEGER, 10)[0],
    failWake: (extra: string[] = [], at = 20_000) => (
      host.sendFails.add(captainId),
      host.setNow(at),
      report("Final: done", extra)
    ),
    reportPushes: () =>
      host.pushes.filter(
        (p) =>
          p.method === "notifications.send" &&
          (p.input as { title?: string }).title === "Report not delivered: BBPLUGINS-1",
      ),
    stall: async () => {
      host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
      await passAt(20_000);
      host.setNow(20_000 + 20 * 60_000);
    },
  });
}

describe("bb captain report", () => {
  test.each([
    ["Final", "Final: shipped the seam"],
    ["Blocked", "Blocked: Choose the attachment path"],
  ] as const)("%s: one comment, one crew_reports row and one wake", async (_name, body) => {
    const { host, store, captainId, crew, report, reports, wakes } = await reportHost();
    host.setNow(20_000);
    const res = await ok(report(body, ["--json"]));
    const comments = commentsOn(host, "BBPLUGINS-1");
    // A plain comment: Tasks sends no wake of its own.
    expectOne(comments, {
      body,
      authorName: `agent (${crew})`,
      source: "agent",
      threadId: crew,
      notifyParent: false,
    });
    const commentId = comments[0]?.id;
    const shared = { firstLine: body, delivery: { state: "delivered" } };
    expect(firstResult(res)).toMatchObject({
      id: "BBPLUGINS-1",
      ok: true,
      state: "reported",
      comment: commentId,
      thread: crew,
      captain: captainId,
      ...shared,
    });
    expectOne(reports(), {
      threadId: crew,
      taskKey: "BBPLUGINS-1",
      commentId,
      notify: true,
      createdAt: 20_000,
      ...shared,
    });
    const preset = store.issueThreadsOf([crew])[0]?.presetName;
    expect(preset).toBeTruthy();
    expect(wakes()).toEqual([
      {
        threadId: captainId,
        text: `[tasks] BBPLUGINS-1 ${body} · ${crew} ${preset} · report ${reports()[0]?.token}`,
        mode: "steer-if-active",
        senderThreadId: crew,
      },
    ]);
  });

  test("a multi-line --body-file posts the whole body; the wake carries its first line", async () => {
    const { host, crew, run, wakes } = await reportHost();
    const body = "\n  Final: tracker seam in\n\nBranch: scott/x\nHead: abc\n";
    /** Write a report body to a file the fake bb reads from disk. */
    const path = writeDrive(host, "reports", "final.md", body);
    const res = await ok(run(["report", "BBPLUGINS-1", "--body-file", path], crew));
    expect(res.stdout).toMatch(/^BBPLUGINS-1 {2}\S+ {2}reported {2}woke thr_/u);
    expect(commentsOn(host, "BBPLUGINS-1").map((c) => c.body)).toEqual([body]);
    expect(wakes().map((m) => m.text)).toEqual([
      expect.stringMatching(
        new RegExp(`^\\[tasks\\] BBPLUGINS-1 Final: tracker seam in · ${crew} `, "u"),
      ),
    ]);
  });

  test("clears the report-due mark: the crew row reads idle, not stalled, and no stall wake follows", async () => {
    const { host, stall, statusRow, report, passAt, wakes } = await reportHost();
    await stall();
    expect((await statusRow())?.state).toBe("stalled");
    await ok(report());
    expect(await statusRow()).toMatchObject({
      state: "idle",
      note: expect.stringMatching(/reported .+ ago/u),
    });
    host.sent.length = 0;
    await passAt(20_000 + 40 * 60_000);
    expect(wakes()).toEqual([]);
  });

  test("a failed wake retries on 1, 2, 5, 15, 15 minute backoff, then shows as undeliverable", async () => {
    const s = await reportHost();
    const { host, store, captainId, crew } = s;
    host.updateThread(crew, { status: "idle", updatedAt: 20_000 });
    let at = 20_000;
    const first = await ok(s.failWake(["--json"], at));
    const busy = `thread ${captainId} is busy`;
    expect(firstResult(first)).toMatchObject({
      ok: true,
      delivery: { state: "pending", reason: busy },
    });
    expect((await s.statusRow())?.state).toBe("idle");
    expect(store.dueReports(at, 10)).toEqual([]);

    for (const [i, wait] of [1, 2, 5, 15, 15].map((m) => m * 60_000).entries()) {
      expect(s.due(), `after send ${i + 1}`).toMatchObject({
        attempts: i + 1,
        nextAttemptAt: at + wait,
      });
      await s.passAt(at + wait - 1);
      expect(s.due()?.attempts, `before send ${i + 2}`).toBe(i + 1);
      await s.passAt((at += wait));
    }
    expect(s.due()).toBeUndefined();
    const gaveUp = `gave up after ${REPORT_MAX_ATTEMPTS} attempts`;
    expect(s.reports()[0]?.delivery).toMatchObject({
      state: "undeliverable",
      reason: `${gaveUp}: ${busy}`,
    });
    expect(await s.statusRow()).toMatchObject({
      state: "undeliverable",
      note: expect.stringContaining(gaveUp),
    });
    expect(s.reportPushes()).toHaveLength(1);
    // Settled: later passes send nothing more.
    host.sendFails.delete(captainId);
    host.sent.length = 0;
    await s.passAt(at + 60 * 60_000);
    expect(s.wakes()).toEqual([]);
  });

  test("an owed wake keeps the check busy with no live crew, then reads delivered on retry; archived Captain exits 1", async () => {
    const s = await reportHost();
    await s.failWake();
    s.host.updateThread(s.crew, { archivedAt: 21_000 });
    expect((await s.passAt(20_500)).busy).toBe(true);
    s.host.sendFails.delete(s.captainId);
    s.host.sent.length = 0;
    await s.passAt(20_000 + REPORT_BACKOFF_MS[0]!);
    expect(s.wakes()).toHaveLength(1);
    expect(s.reports()[0]?.delivery).toEqual({ state: "delivered" });
    expect(s.store.owesReports()).toBe(false);
    expect((await s.host.server.check.pass()).busy).toBe(false);

    const a = await reportHost();
    a.host.updateThread(a.captainId, { archivedAt: 30_000 });
    // The registry still holds it live, so the report posts, then its wake cannot land.
    const res = await fail(a.report(), "do not re-post the report");
    expect(res.stdout).toContain(`wake undeliverable: parent thread ${a.captainId} is archived`);
  });

  test("refuses Captain, stranger, helper, terminal, unbound/detached crew, and bare Tasks attachments", async () => {
    const { host, tasks, captainId, crew, dispatch, run, report, taskWakes } = await reportHost();
    host.addThread({ id: "thr_stranger" });
    host.addThread({ id: "thr_helper", parentThreadId: captainId, environmentId: "env_mac" });
    const other = await dispatch("BBPLUGINS-2");
    host.attach(taskOf(host, "BBPLUGINS-2")?.id ?? "", crew, "Implement");

    for (const [thread, key, reason] of [
      [captainId, "BBPLUGINS-1", `${captainId} is the Plugins Captain; only its crew report`],
      ["thr_stranger", "BBPLUGINS-1", "thr_stranger is not a Captain or one of its crew"],
      ["thr_helper", "BBPLUGINS-1", "thr_helper is not crew of the Plugins Captain"],
      [undefined, "BBPLUGINS-1", "not run from a bb thread"],
      [crew, "BBPLUGINS-2", `${crew} is not crew on BBPLUGINS-2; it works on BBPLUGINS-1`],
      [other, "BBPLUGINS-1", `${other} is not crew on BBPLUGINS-1; it works on BBPLUGINS-2`],
    ] as const) {
      for (const argv of [
        ["report", key, "--body", "Final: done"],
        ["milestone", key, "--body", "halfway"],
      ]) {
        const res = await run(argv, thread);
        const lbl = `${thread} ${argv.join(" ")}`;
        const exp =
          argv[0] === "milestone"
            ? reason.replace("only its crew report", "only its crew post milestones")
            : reason;
        expect(res.exitCode, lbl).toBe(1);
        expect(res.stderr, lbl).toContain(exp);
        expect(res.stderr, lbl).toContain(`fix: run this from a crew thread bound to ${key}`);
        expect(res.stderr, lbl).not.toMatch(/--captain|the Captain thread/u);
      }
    }
    tasks.taskThreads = tasks.taskThreads.filter((r) => r.threadId !== crew);
    await fail(
      report(),
      `${crew} was detached from BBPLUGINS-1`,
      "fix: run this from a crew thread bound to BBPLUGINS-1",
    );
    expect(tasks.comments).toEqual([]);
    expect(taskWakes()).toEqual([]);
  });
});

describe("bb captain milestone & old Tasks report path", () => {
  test("milestone posts a plain comment, wakes no one and leaves report-due owed", async () => {
    const { host, crew, stall, milestone, taskWakes, reports, statusRow } = await reportHost();
    await stall();
    host.sent.length = 0;
    const res = await ok(milestone("tests green", ["--json"]));
    expect(firstResult(res)).toMatchObject({ ok: true, state: "posted", thread: crew });
    expectOne(commentsOn(host, "BBPLUGINS-1"), {
      body: "tests green",
      threadId: crew,
      notifyParent: false,
    });
    expect(taskWakes()).toEqual([]);
    expectOne(reports(), { notify: false, delivery: null, firstLine: "tests green" });
    expect((await statusRow())?.state).toBe("stalled");
  });

  test("old-path reports match status rows and Captain never sends its own wake for them", async () => {
    const [viaOld, viaNew] = [await reportHost(), await reportHost()];
    for (const s of [viaOld, viaNew]) {
      s.host.updateThread(s.crew, { status: "idle", updatedAt: 20_000 });
      s.host.setNow(20_000);
    }
    viaOld.host.report("BBPLUGINS-1", viaOld.crew, "Final: done");
    await ok(viaNew.report());
    const rows = [];
    for (const s of [viaOld, viaNew]) {
      s.host.setNow(25_000);
      rows.push({ ...(await s.statusRow()), thread: "<crew>" });
      expectOne(s.reports(), { threadId: s.crew, notify: true, delivery: { state: "delivered" } });
    }
    expect(rows[0]).toEqual(rows[1]);
    expect(rows[0]).toMatchObject({ state: "idle" });

    const s = await reportHost();
    s.host.report("BBPLUGINS-1", s.crew, "Final: done").delivery = { state: "pending" };
    s.host.setNow(20_000);
    await s.as(["status", "--all"]);
    await s.passAt(20_000 + 60 * 60_000);
    expect(s.taskWakes()).toEqual([]);
    expect(s.store.owesReports()).toBe(false);
  });
});

describe("bb captain task", () => {
  test("show --json returns task, comments with source.threadId, pull requests, attachments and reports", async () => {
    const { host, tasks, captainId, crew, milestone, report, okJson, as } = await reportHost();
    const taskId = taskOf(host, "BBPLUGINS-1")?.id ?? "";
    const prUrl = "https://github.com/get-bb/bb-plugins/pull/42";
    tasks.attachments.set(taskId, [{ id: "att_1", fileName: "brief.png" }]);
    attachPr(host, taskId, {
      url: prUrl,
      number: 42,
      title: "Render PR images",
      threadIds: [crew],
    });
    host.setNow(20_000);
    await milestone("halfway");
    host.setNow(30_000);
    await report("Final: done\n\nmore");
    const row = (firstLine: string, notify: boolean, at: number, delivery: unknown) => ({
      threadId: crew,
      commentId: expect.any(String),
      firstLine,
      notify,
      createdAt: new Date(at).toISOString(),
      delivery,
    });
    const src = { kind: "agent", threadId: crew };
    const expected = {
      ok: true,
      task: {
        key: "BBPLUGINS-1",
        title: "Render PR images",
        status: "in_progress",
        description: "Target branch: main",
      },
      attachments: [{ id: "att_1", fileName: "brief.png" }],
      pullRequests: [expect.objectContaining({ url: prUrl })],
      comments: [
        expect.objectContaining({ body: "halfway", source: src }),
        expect.objectContaining({ body: "Final: done\n\nmore", source: src, attachments: [] }),
      ],
      reports: [
        row("halfway", false, 20_000, null),
        row("Final: done", true, 30_000, { state: "delivered" }),
      ],
    };
    for (const thread of [captainId, crew])
      expect((await okJson(["task", "show", "bbplugins-1"], thread)).body).toMatchObject(expected);
    const text = await ok(as(["task", "show", "BBPLUGINS-1"]));
    expect(text.stdout).toContain("BBPLUGINS-1  in_progress  Render PR images");
    expect(text.stdout).toContain("Reports (2)");
  });

  test("show and status refuse foreign tasks, unsupported statuses, and crew", async () => {
    const { host, captainId, crew, run } = await reportHost();
    host.addTask("OTHER-1", { title: "Elsewhere" });
    for (const [argv, thread, expected] of [
      [["task", "show", "OTHER-1"], captainId, "OTHER-1 is not in this Captain's repos"],
      [
        ["task", "status", "BBPLUGINS-2", "in_review"],
        captainId,
        '"in_review" is not a status this sets; fix: pass done or canceled',
      ],
      [["task", "status", "BBPLUGINS-1", "done"], crew, `${crew} is crew of the Plugins Captain`],
    ] as [string[], string, string][])
      await fail(run(argv, thread), expected);
    expect(taskOf(host, "BBPLUGINS-1")?.status).toBe("in_progress");
  });

  test.each(["done", "canceled"])(
    "status %s sets it and posts --reason as a comment",
    async (status) => {
      const { host, captainId, okJson } = await reportHost();
      const reason = "superseded by BBPLUGINS-1";
      const { body } = await okJson(["task", "status", "BBPLUGINS-2", status, "--reason", reason]);
      expect(body.results[0]).toMatchObject({
        id: "BBPLUGINS-2",
        ok: true,
        state: status,
        status,
        was: "todo",
        reason,
      });
      expect(taskOf(host, "BBPLUGINS-2")?.status).toBe(status);
      expectOne(commentsOn(host, "BBPLUGINS-2"), {
        body: `${status === "done" ? "Done" : "Canceled"}: ${reason}`,
        authorName: "Plugins Captain",
        threadId: captainId,
      });
    },
  );

  test("show carries old-path reports and degrades gracefully when pull requests or crew sync fail", async () => {
    const { host, tasks, crew, okJson } = await reportHost();
    host.setNow(20_000);
    host.report("BBPLUGINS-1", crew, "Final: via tasks\n\nmore");
    for (const [failing, warning, extra] of [
      ["listTaskPullRequests", "warning: pull requests not read:", { ok: true, pullRequests: [] }],
      ["crewSnapshot", "warning: reports not synced:", {}],
    ] as const) {
      tasks.failing.add(failing);
      const { result, body } = await okJson(["task", "show", "BBPLUGINS-1"]);
      expect(result.stderr).toContain(warning);
      expect(body).toMatchObject({
        ...extra,
        reports: [
          expect.objectContaining({ threadId: crew, notify: true, firstLine: "Final: via tasks" }),
        ],
      });
    }
  });

  test("status posts --reason once, supersedes open ship asks, refreshes crew, and posts with listComments down", async () => {
    const { host, store, tasks, captainId, as, taskStatus, invalidations } = await reportHost();
    openShipAsk(
      host,
      captainId,
      "Ship BBPLUGINS-1: Render PR images",
      `Review passed at ${"b".repeat(40)}.`,
    );
    const before = invalidations().length;
    await ok(taskStatus("BBPLUGINS-1", "done", "landed"));
    await ok(taskStatus("BBPLUGINS-1", "done", "landed"));
    expect(commentsOn(host, "BBPLUGINS-1").filter((c) => c.body === "Done: landed")).toHaveLength(
      1,
    );
    expect(store.openAsksOnTask("BBPLUGINS-1").filter((a) => a.kind === "ship")).toEqual([]);
    expect(invalidations().slice(before)).toContain(crewTag(captainId));

    tasks.failing.add("listComments");
    await ok(taskStatus("BBPLUGINS-2", "done", "checked"));
    await ok(as(["verdict", "BBPLUGINS-2", "review", "skipped", "--reason", "Docs only"]));
    expect(tasks.comments.map((c) => c.body)).toEqual(
      expect.arrayContaining(["Done: checked", "Verdict: review skipped. Docs only"]),
    );
  });
});

describe("bb captain report: delivery & files", () => {
  test("unattached dispatched crew can report, and refused sender is resent without sender", async () => {
    const s1 = await captainSession({
      tasksDeadlineMs: 50,
      tasks: [{ key: "BBPLUGINS-1", title: "Render PR images" }],
    });
    s1.host.tasks.attachMode = "hang-unattached";
    await s1.as(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);
    s1.host.tasks.attachMode = "ok";
    const crew = lastCrew(s1.host);
    expect(s1.host.server.store.crewRole(crew)?.attachedAt).toBeNull();
    expect(s1.host.tasks.taskThreads.some((r) => r.threadId === crew)).toBe(false);
    await ok(s1.run(["report", "BBPLUGINS-1", "--body", "Blocked: Provide a key"], crew));
    expect(sentTexts(s1.host, s1.captainId)).toEqual([
      `[tasks] BBPLUGINS-1 Blocked: Provide a key · ${crew} · report ${s1.host.server.store.reportsOfTask(s1.host.tasks.tasks[0]!.id)[0]?.token}`,
    ]);

    const s2 = await reportHost();
    s2.host.refusedSenders.add(s2.crew);
    await ok(s2.report());
    expectOne(s2.wakes(), { text: expect.stringMatching(/^\[tasks\] BBPLUGINS-1 Final: done/u) });
    expect(s2.wakes()[0]?.senderThreadId).toBeUndefined();
  });

  test("an abort during send 6 writes nothing: the report stays pending, the send uncounted", async () => {
    const { host, store, failWake, passAt, due } = await reportHost();
    let at = 20_000;
    await failWake([], at);
    for (const delay of REPORT_BACKOFF_MS) await passAt((at += delay));
    const before = due();
    expect(before).toMatchObject({ attempts: 5, delivery: { state: "pending" } });
    const nextAt = before?.nextAttemptAt ?? at;
    host.setNow(nextAt);
    const hold = deferred();
    host.threadHolds.get = hold.promise;
    const ctrl = new AbortController();
    const pushesBefore = host.pushes.length;
    const pending = retryReports({ bb: host.bb, store, now: () => nextAt }, ctrl.signal);
    await sleep(10);
    ctrl.abort();
    await expect(pending).rejects.toThrow();
    host.threadHolds.get = null;
    hold.resolve();
    expect(store.crewReport(before?.id ?? 0)).toMatchObject({
      attempts: 5,
      delivery: { state: "pending" },
    });
    expect(host.pushes.length).toBe(pushesBefore);
  });

  test.each(["active", "archived", "idle"] as const)(
    "the undeliverable push goes out once with %s crew, on the first send",
    async (state) => {
      const { host, captainId, crew, report, reportPushes, passAt, statusRow } = await reportHost();
      if (state === "archived") host.updateThread(crew, { archivedAt: 15_000 });
      else host.updateThread(crew, { status: state, updatedAt: 20_000 });
      host.updateThread(captainId, { archivedAt: 16_000 });
      host.setNow(20_000);
      await fail(report());
      expect(reportPushes()).toHaveLength(1);
      if (state === "idle") {
        await passAt(25_000);
        expect((await statusRow())?.state).toBe("undeliverable");
      } else {
        host.updateThread(captainId, { archivedAt: null });
        await host.server.check.pass();
      }
      expect(reportPushes()).toHaveLength(1);
    },
  );

  test("validates --body-file paths, relative resolution, and blank milestones", async () => {
    const { host, tasks, crew, run, milestone, wakes } = await reportHost();
    expect((await run(["report", "BBPLUGINS-1", "--body-file", "-"], crew)).stderr).toContain(
      "--body-stdin takes one line only",
    );
    const blank = await fail(
      milestone("  "),
      "the milestone is blank; fix: pass --body with one line",
    );
    expect(blank.stderr).not.toContain("write the report");

    const path = writeDrive(host, "reports", "final.md", "Final: relative\n");
    await ok(
      run(
        ["report", "BBPLUGINS-1", "--body-file", "final.md"],
        crew,
        join(host.storageRoot, "reports"),
      ),
    );
    expect(wakes()[0]?.text).toMatch(/^\[tasks\] BBPLUGINS-1 Final: relative · /u);

    host.updateThread(crew, { environmentId: null });
    const commentsBefore = tasks.comments.length;
    await fail(
      run(["report", "BBPLUGINS-1", "--body-file", path], crew),
      `${crew} has no environment, so its files cannot be read`,
    );
    expect(tasks.comments).toHaveLength(commentsBefore);
  });

  test("a send that lands as the signal aborts is settled, so the Captain gets one wake", async () => {
    const { host, store, captainId, failWake, passAt, taskWakes, reports } = await reportHost();
    await failWake();
    host.sendFails.delete(captainId);
    const at = 80_000;
    host.setNow(at);
    const ctrl = new AbortController();
    const { threads } = host.bb.sdk;
    const send = async (args: Parameters<typeof threads.send>[0]) => {
      const sent = await threads.send(args);
      // A reload lands just as bb takes the message.
      ctrl.abort();
      return sent;
    };
    const bb = { ...host.bb, sdk: { ...host.bb.sdk, threads: { ...threads, send } } };
    await retryReports({ bb, store, now: () => at }, ctrl.signal).catch(() => {});
    await passAt(at + 60 * 60_000);
    expect(taskWakes()).toHaveLength(1);
    expect(reports()[0]?.delivery).toEqual({ state: "delivered" });
  });
});

test("maintenance holds a report and a ship answer through reload and resumes each once", async () => {
  const { host, tasks, captainId, as, run, failWake, passAt, taskWakes } = await reportHost();
  await failWake();
  host.sendFails.delete(captainId);
  const ask = openShipAsk(host, captainId);
  await ok(as(["maintenance", "on", "--reason", "cutover"]));
  const before = tasks.comments.length;
  await ok(run(["ask", "resolve", ask.id, "--answer", "Ship"]));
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
    await ok(as(args));
  await passAt(200_000);
  expect(host.server.store.ask(ask.id)).toMatchObject({
    answer: "Ship",
    answerDeliveredAt: null,
    deliveryAttempts: 0,
  });
  expect(tasks.comments).toHaveLength(before);
  expect(taskWakes()).toHaveLength(0);
  expect(JSON.parse((await as(["maintenance", "status", "--json"])).stdout).pending).toMatchObject({
    reports: 1,
    answers: 1,
  });
  await ok(as(["maintenance", "off"]));
  await passAt(210_000);
  await passAt(220_000);
  expect(JSON.parse((await as(["maintenance", "status", "--json"])).stdout).pending).toMatchObject({
    reports: 0,
    answers: 0,
  });
  expect(taskWakes()).toHaveLength(1);
  expect(tasks.comments.filter((c) => c.body.includes("Answered: Ship"))).toHaveLength(1);
  expect(askWakes(host, captainId, ask.id)).toHaveLength(1);
});

async function heldShipAnswer() {
  const s = await captainSession({ tasks: ["BBPLUGINS-1"] });
  const { host, captainId, as, run } = s;
  const ask = openShipAsk(host, captainId);
  const pass = () => host.server.check.pass();
  const resolve = (answer?: string) =>
    run(["ask", "resolve", ask.id, ...(answer ? ["--answer", answer] : [])]);
  await ok(as(["maintenance", "on"]));
  await ok(resolve("Ship"));
  await ok(as(["maintenance", "off"]));
  return Object.assign(s, {
    ask,
    store: host.server.store,
    tasks: host.tasks,
    pass,
    resolve,
    drop: (): Promise<CliRes> => as(["maintenance", "drop-comment", ask.id]),
    archive: () => as(["archive"]),
    savedAsk: () => host.server.store.ask(ask.id),
    exhaust: () => runPasses(host, 6),
    expectArchiveBlocked: async () => expect((await as(["archive"])).stderr).toContain(ask.id),
  });
}

test("archive waits for the pending answer and held comment; missing tasks stop polling until explicit retry", async () => {
  const s = await heldShipAnswer();
  await s.expectArchiveBlocked();
  s.tasks.failing.add("listComments");
  await s.pass();
  expect(s.savedAsk()?.answerDeliveredAt).not.toBeNull();
  await s.expectArchiveBlocked();
  s.tasks.failing.clear();
  await s.pass();
  await ok(s.archive());
  expect(s.store.captain(s.captainId)?.archivedAt).not.toBeNull();

  const m = await heldShipAnswer();
  const removed = m.tasks.tasks.splice(0);
  await m.exhaust();
  expect((await m.pass()).busy).toBe(false);
  expect((await m.as(["status"])).stdout).toContain(`bb captain ask resolve ${m.ask.id}`);
  m.tasks.tasks.push(...removed);
  await m.pass();
  expect(m.tasks.comments).toHaveLength(0);
  await ok(m.resolve());
  await m.pass();
  expect(m.tasks.comments).toHaveLength(1);
  expect(askWakes(m.host, m.captainId, m.ask.id)).toHaveLength(1);
});

test("replay keeps an accepted comment through an unavailable list read and never reposts", async () => {
  const { host, tasks, pass } = await heldShipAnswer();
  const expectHeld = (held: number) => {
    expect(tasks.comments).toHaveLength(1);
    expect(host.server.store.heldComments()).toHaveLength(held);
  };
  tasks.onComment = () => {
    throw new Error("lost acknowledgement");
  };
  await pass();
  expectHeld(1);
  tasks.onComment = undefined;
  await host.reload();
  tasks.failing.add("listComments");
  await pass();
  expectHeld(1);
  tasks.failing.clear();
  await pass();
  expectHeld(0);
});

test("explicitly dropping an exhausted comment preserves the answer, unblocks archive, and keeps pending wakes", async () => {
  const s1 = await heldShipAnswer();
  s1.tasks.tasks.splice(0);
  await fail(s1.drop());
  await s1.exhaust();
  expect((await s1.as(["status"])).stdout).toContain(
    `bb captain maintenance drop-comment ${s1.ask.id}`,
  );
  await s1.expectArchiveBlocked();
  const saved = s1.savedAsk();
  expect(saved?.answer).toBe("Ship");
  await ok(s1.drop());
  expect(s1.savedAsk()).toEqual(saved);
  await ok(s1.archive());

  const s2 = await heldShipAnswer();
  s2.tasks.tasks.splice(0);
  s2.host.sendFails.add(s2.captainId);
  await s2.exhaust();
  await ok(s2.drop());
  expect(s2.savedAsk()?.answerDeliveredAt).toBeNull();
  await s2.expectArchiveBlocked();
  s2.host.sendFails.delete(s2.captainId);
  await ok(s2.resolve());
  expect(askWakes(s2.host, s2.captainId, s2.ask.id)).toHaveLength(1);
  await ok(s2.archive());
});

test("invalid summaries leave no comments, reports or wakes", async () => {
  const s = await reportHost();
  for (const body of [
    "  ",
    "done",
    "Final: ",
    "Blocked:",
    "Blocked: I cannot proceed",
    "Blocked: Credentials expired yesterday",
    "Blocked: Credentials are missing",
    "Blocked: API is down",
    "Blocked: Auth failed",
    "Blocked: " + "a".repeat(81),
  ])
    await fail(s.report(body));
  expect(s.tasks.calls.filter((c) => c.method === "createComment")).toHaveLength(0);
  expect(s.reports()).toEqual([]);
  expect(s.wakes()).toEqual([]);
});

test("delayed wakes resolve one immutable ID and declared files only", async () => {
  const s = await reportHost();
  const taskId = s.tasks.tasks[0]!.id;
  s.tasks.attachments.set(taskId, [
    { id: "file", fileName: "old.png" },
    { id: "other", fileName: "other.png" },
  ]);
  const body = "Final: original\nAttachments: file old.png";
  await ok(s.report(body));
  const token = s.wakes()[0]!.text.split(" ").at(-1)!;
  const id = s.reports()[0]!.commentId;
  await ok(s.milestone("next"));
  await ok(s.report("Final: newer"));
  const cmd = ["report", "show", token];
  expect((await s.okJson(cmd)).body).toMatchObject({
    body,
    commentId: id,
    attachments: [{ id: "file", mime: "image/png", sizeBytes: null }],
  });
  await fail(s.as(["report", "show"]), "ambiguous");
  expect(s.store.reportByToken("thr_foreign", token)).toBeUndefined();
  await fail(s.run(cmd, s.crew));
  const original = s.tasks.comments[0]!;
  original.body = "Final: replaced";
  await fail(s.as(cmd), "changed");
  original.body = body;
  await ok(s.as(cmd));
  expect(s.store.missingEvidence(s.captainId)).toEqual([]);
  s.tasks.attachments.clear();
  await fail(s.as(cmd), "expired");
  expect(await s.rpc("crew", { captainId: s.captainId })).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({ title: expect.stringContaining("Retry report evidence") }),
    ]),
  });
});
test("v1 reconciles lost reply after restart and separates a frozen-clock tell", async () => {
  const s = await reportHost();
  s.tasks.onComment = () => {
    throw new Error("reply lost");
  };
  await fail(s.report());
  s.tasks.onComment = undefined;
  await s.host.reload();
  await ok(s.report());
  await ok(s.report());
  expect(s.tasks.comments).toHaveLength(1);
  expect(s.wakes()).toHaveLength(1);
  await ok(s.as(["tell", s.crew, "--message", "Repeat"]));
  await ok(s.report());
  expect(s.tasks.comments).toHaveLength(2);
  expect(new Set(s.wakes().map((w) => w.text))).toHaveProperty("size", 2);
});

test("imperatives can request a check with a subordinate clause", async () => {
  const s = await reportHost();
  for (const action of [
    "Provide a key",
    "Choose a target",
    "Confirm whether CI is green",
    "Confirm that CI is green",
    "Confirm CI is green",
    "Verify prod is healthy",
    "Check auth is enabled",
    "Retry failed tests",
  ])
    await ok(s.report("Blocked: " + action));
});

test("lost v1 reply reconciles display dimensions while preserving edits and explicit sizes", async () => {
  const s = await reportHost();
  const url = "/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=file";
  const body = `Final: proof\nAttachments: file proof.png\n![proof](${url}) ![fixed](${url}&w=4&h=5) ![next](<${url}>)`;
  s.tasks.attachments.set(s.tasks.tasks[0]!.id, [{ id: "file", fileName: "proof.png" }]);
  const display = body.replaceAll(/=file(?=[)>])/gu, "=file&w=100&h=200");
  s.tasks.onComment = () => {
    s.tasks.comments[0]!.body = display;
    throw new Error("lost reply");
  };
  await fail(s.report(body));
  s.tasks.onComment = undefined;
  await s.host.reload();
  await ok(s.report(body));
  expect(s.tasks.comments).toHaveLength(1);
  expect(s.wakes()).toHaveLength(1);
  const cmd = ["report", "show", s.wakes()[0]!.text.split(" ").at(-1)!];
  expect((await s.okJson(cmd)).body).toMatchObject({ body });
  for (const edit of [
    display.replace("w=4", "w=8"),
    display.replace("w=100", "w=x"),
    display + " edited",
  ]) {
    s.tasks.comments[0]!.body = edit;
    await fail(s.as(cmd), "changed");
  }
});

test("tell advances the missing-role fallback obligation across reload at frozen time", async () => {
  const s = await reportHost();
  s.host.bb.storage.database().prepare("DELETE FROM crew_roles WHERE thread_id=?").run(s.crew);
  await ok(s.report());
  await ok(s.as(["tell", s.crew, "--message", "Repeat"]));
  await s.host.reload();
  await ok(s.report());
  await ok(s.report());
  expect(s.tasks.comments).toHaveLength(2);
  expect(s.wakes()).toHaveLength(2);
  expect(new Set(s.wakes().map((w) => w.text.split(" ").at(-1))).size).toBe(2);
});

test("client preview errors survive metadata reads, reload and other files loading", async () => {
  const s = await reportHost();
  const files = ["one", "two"].map((id) => ({ id, fileName: id + ".png" }));
  s.tasks.attachments.set(s.tasks.tasks[0]!.id, files);
  await ok(s.report("Final: screenshots\nAttachments: one one.png\nAttachments: two two.png"));
  const token = s.reports()[0]!.token!;
  const result = (id: string, loaded: boolean) =>
    s.rpc("reportPreviewResult", {
      captainId: s.captainId,
      token,
      id,
      loaded,
      ...(loaded ? {} : { reason: "HTTP 404" }),
    });
  await expect(result("foreign", false)).rejects.toThrow();
  await result("one", false);
  await result("two", false);
  await s.host.reload();
  await ok(s.as(["report", "show", token]));
  await result("two", true);
  expect(s.host.server.store.missingEvidence(s.captainId)).toHaveLength(1);
  await result("one", true);
  expect(s.host.server.store.missingEvidence(s.captainId)).toEqual([]);
});

test("undeliverable and evidence alerts are independently dismissible", async () => {
  const s = await reportHost();
  s.host.updateThread(s.crew, { status: "idle", updatedAt: 20000 });
  await ok(s.failWake());
  for (let i = 1; i < REPORT_MAX_ATTEMPTS; i++) await s.passAt(s.due()!.nextAttemptAt!);
  const row = s.reports()[0]!;
  s.store.evidenceError(row.id, "missing");
  const keys = async () =>
    ((await s.rpc("crew", { captainId: s.captainId })) as { items: { key: string }[] }).items.map(
      (item) => item.key,
    );
  const delivery = "health:report:" + row.commentId;
  const evidence = "health:evidence:" + row.commentId;
  expect(await keys()).toEqual(expect.arrayContaining([delivery, evidence]));
  await s.rpc("dismiss", { captainId: s.captainId, key: delivery });
  expect(await keys()).toContain(evidence);
  expect(await keys()).not.toContain(delivery);
  await s.rpc("dismiss", { captainId: s.captainId, key: evidence });
  expect(await keys()).not.toContain(evidence);
});

test("missing evidence uses the partial Captain index for either task schema", async () => {
  const s = await reportHost();
  const db = s.host.bb.storage.database();
  for (const native of [false, true]) {
    const store = issuesTables(db, native);
    const prepare = vi.spyOn(db, "prepare");
    store.missingEvidence(s.captainId);
    const sql = prepare.mock.calls[0]?.[0];
    prepare.mockRestore();
    expect(sql).toContain(native ? "linear_issue_id" : "task_id");
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(s.captainId);
    expect(plan).toContainEqual(
      expect.objectContaining({
        detail: expect.stringContaining("USING INDEX report_evidence_error"),
      }),
    );
  }
});

test("preview health invalidates crew only on a durable error transition", async () => {
  const s = await reportHost();
  const taskId = s.tasks.tasks[0]!.id;
  const file = {
    id: "proof",
    fileName: "proof.png",
    mime: "image/png",
    sizeBytes: 68,
    isImage: true,
  };
  s.tasks.attachments.set(taskId, [file]);
  await ok(s.report("Final: done\nAttachments: proof proof.png"));
  const input = { captainId: s.captainId, token: s.reports()[0]!.token!, id: file.id };
  const preview = () => s.rpc("reportPreview", input);
  const outcome = (loaded: boolean) =>
    s.rpc("reportPreviewResult", {
      ...input,
      loaded,
      ...(loaded ? {} : { reason: "decode failed" }),
    });
  const start = s.invalidations().length;
  const changes = () =>
    s
      .invalidations()
      .slice(start)
      .filter((tag) => tag === crewTag(s.captainId)).length;
  expect(await preview()).toMatchObject({ kind: "image", size: 68, mime: file.mime, base64: null });
  await outcome(true);
  expect(changes()).toBe(0);
  await outcome(false);
  await outcome(false);
  await preview();
  expect(changes()).toBe(1);
  await outcome(true);
  expect(changes()).toBe(2);
  s.tasks.attachments.clear();
  await expect(preview()).rejects.toThrow(/Missing/u);
  await expect(preview()).rejects.toThrow(/Missing/u);
  expect(changes()).toBe(3);
  s.tasks.attachments.set(taskId, [file]);
  await preview();
  expect(changes()).toBe(4);
});

test("unresolved delivery survives reads and reload, with one targeted retry and idempotent ack", async () => {
  const { host, report, as, passAt, rpc, captainId, wakes } = await reportHost();
  await ok(report());
  const [pending] = host.server.store.pendingObligations(captainId, 1e7);
  expect(pending?.kind).toBe("report");
  const id = pending!.id;
  await ok(as(["report", "show", id]));
  await ok(as(["status"]));
  host.updateThread(captainId, { status: "active" });
  await passAt(950000);
  expect(host.server.store.noticeSentAt(NOTICE.obligationHealth("report", id))).toBeNull();
  host.updateThread(captainId, { status: "idle" });
  await passAt(1000000);
  const key = NOTICE.obligationHealth("report", id);
  const first = host.server.store.noticeSentAt(key);
  expect(first).toBe(1000000);
  await host.reload();
  await passAt(2000000);
  expect(host.server.store.noticeSentAt(key)).toBe(first);
  const crew = await rpc<{ items: { key: string }[] }>("crew", { captainId });
  expect(crew.items.filter((x) => x.key === key)).toHaveLength(1);
  const retry = () =>
    rpc("retryObligation", { captainId, obligationKind: "report", obligationId: id });
  const before = wakes().length;
  expect(await Promise.all([retry(), retry()])).toEqual([true, false]);
  expect(wakes()).toHaveLength(before + 1);
  expect(wakes().at(-1)?.text).toContain(id);
  const visible = async () =>
    (await rpc<{ items: { key: string }[] }>("crew", { captainId })).items.filter(
      (x) => x.key === key,
    );
  await passAt(2899999);
  expect(await visible()).toEqual([]);
  await passAt(2900000);
  expect(await visible()).toMatchObject([
    { since: 2000000, action: { kind: "open-thread", threadId: captainId } },
  ]);
  expect(await retry()).toBe(false);
  expect(host.server.store.noticeSentAt(key)).toBe(first);
  await ok(as(["ack", "report", id]));
  await ok(as(["ack", "report", id]));
  expect(await retry()).toBe(false);
  expect(host.server.store.pendingObligations(captainId, 1e7)).toEqual([]);
});
test("a durable tell handles only the addressed crew report", async () => {
  const { host, as, report, captainId, impl: crew, rev: second } = await reviewPair();
  const store = host.server.store;
  await report(crew);
  await report(second);
  expectCliOk(await as(["round", "rescope", reviewKey, "--reason", "no changes"]));
  const pending = store.pendingObligations(captainId, 1e7);
  expect(pending).toHaveLength(2);
  const other = pending.find((row) => store.reportByToken(captainId, row.id)?.threadId === second);
  expect(other).toBeDefined();
  await ok(as(["tell", crew, "--message", "Please revise"]));
  expect(store.pendingObligations(captainId, 1e7)).toEqual([other]);
});

test("an uncertain retry stays visible across reload without sending twice", async () => {
  const { host, report, passAt, captainId, rpc, wakes } = await reportHost();
  await ok(report());
  await passAt(1000000);
  const id = host.server.store.pendingObligations(captainId, 1e7)[0]!.id;
  const key = NOTICE.obligationHealth("report", id);
  expect(host.server.store.claimRetry(captainId, "report", id, 1000001)).toContain(id);
  const count = wakes().length;
  await host.reload();
  await passAt(1000010);
  const read = async () =>
    (await rpc<{ items: { key: string }[] }>("crew", { captainId })).items.filter(
      (i) => i.key === key,
    );
  expect(await read()).toMatchObject([
    {
      title: expect.stringContaining("Retry unconfirmed"),
      since: 1000001,
      action: { kind: "open-thread", threadId: captainId },
    },
  ]);
  expect(
    await rpc("retryObligation", { captainId, obligationKind: "report", obligationId: id }),
  ).toBe(false);
  await rpc("dismiss", { captainId, key });
  expect(await read()).toEqual([]);
  expect(wakes()).toHaveLength(count);
});

test("baseline only historical deliveries on upgrade and preserve new pending reports", async () => {
  const { host, report, passAt, captainId } = await reportHost();
  await ok(report());
  const db = host.bb.storage.database();
  const routine = host.server.store.routinesOf(captainId)[0]!;
  host.server.store.recordRoutineRun(
    {
      routineId: routine.id,
      trigger: "schedule",
      status: "sent",
      reason: null,
      at: 10,
      wakeId: "historic",
    },
    true,
    "historic",
  );
  db.exec(
    "DROP INDEX report_outcomes; ALTER TABLE crew_reports DROP COLUMN outcome_state; ALTER TABLE routine_runs DROP COLUMN outcome_state;",
  );
  await host.reload();
  await passAt(1e6);
  expect(host.server.store.pendingObligations(captainId, 1e7)).toEqual([]);
  expect(host.server.store.surfacedObligations(captainId, 1e7)).toEqual([]);
  expect(host.server.store.routineRuns(routine.id)[0]).toMatchObject({
    outcomeState: "handled",
    outcomeAction: "pre-tracking",
  });
  await ok(report("Final: new work"));
  await host.reload();
  await passAt(2e6);
  await passAt(3e6);
  expect(host.server.store.surfacedObligations(captainId, 1e7)).toHaveLength(1);
});

test.each([
  [
    "ask",
    "Pick one",
    "--task",
    "BBPLUGINS-1",
    "--option",
    "A",
    "--option",
    "B",
    "--detail",
    "Why.",
  ],
  ["post", "Result", "--task", "BBPLUGINS-1", "--kind", "result"],
])("an identical %s cannot handle a newer report", async (...args) => {
  const { report, as, store, captainId } = await reportHost();
  await ok(as(args));
  await ok(report());
  expect((await ok(as(args))).stdout).toContain("exists");
  expect(store.pendingObligations(captainId, 1e7)).toHaveLength(1);
});

test("overdue reads join notice state without individual lookups for dismissed runs", async () => {
  const { host, captainId, passAt, rpc } = await reportHost();
  const store = host.server.store;
  const routine = store.routinesOf(captainId)[0]!;
  for (let n = 0; n < 32; n++) {
    const id = "batch-" + n;
    store.recordRoutineRun(
      {
        routineId: routine.id,
        trigger: "schedule",
        status: "sent",
        reason: null,
        at: 10,
        wakeId: id,
      },
      true,
      "wake",
    );
    const key = NOTICE.obligationHealth("routine", id);
    store.claimNotice(key, 100);
    if (n) store.dismissNotice(key, 200);
    else store.deferNotice(key, 200, { snoozedUntil: 3e6, skipOrder: 2 });
  }
  const reads = [
    vi.spyOn(store, "noticeSentAt"),
    vi.spyOn(store, "noticeDismissed"),
    vi.spyOn(store, "noticeDefer"),
  ];
  await passAt(1e6);
  const { items } = await rpc<{ items: { key: string }[] }>("crew", { captainId });
  expect(items.filter((r) => r.key.startsWith("health:obligation:"))).toMatchObject([
    { key: NOTICE.obligationHealth("routine", "batch-0"), snoozedUntil: 3e6, skipOrder: 2 },
  ]);
  for (const spy of reads) {
    expect(spy.mock.calls.filter(([key]) => key.startsWith("health:obligation:"))).toEqual([]);
    spy.mockRestore();
  }
});

test("a missing attachment fails only its preview while report show still checks every file", async () => {
  const s = await reportHost();
  const task = s.tasks.tasks[0]!.id;
  const a = { id: "a", fileName: "a.png", sizeBytes: 68 };
  const b = { id: "b", fileName: "b.png", sizeBytes: 68 };
  s.tasks.attachments.set(task, [a, b]);
  await ok(s.report("Final: screenshots\nAttachments: a a.png\nAttachments: b b.png"));
  const token = s.reports()[0]!.token!;
  const preview = (id: string) => s.rpc("reportPreview", { captainId: s.captainId, token, id });
  const health = () => JSON.parse(s.store.reportByToken(s.captainId, token)!.evidenceError ?? "{}");
  s.tasks.attachments.set(task, [a]);
  await expect(preview("b")).rejects.toThrow(/Missing/u);
  await expect(preview("a")).resolves.toMatchObject({
    kind: "image",
    size: 68,
    mime: "image/png",
    base64: null,
  });
  await expect(preview("other")).rejects.toThrow(/not in this report/u);
  expect(health()).toEqual({ "metadata:b": expect.stringContaining("attachment: b") });
  await fail(s.as(["report", "show", token]), "expired");
  expect(health()).toHaveProperty("metadata");
  s.tasks.attachments.set(task, [b]);
  await expect(preview("a")).rejects.toThrow(/Missing/u);
  await preview("b");
  expect(Object.keys(health()).sort()).toEqual(["metadata", "metadata:a"]);
  s.tasks.attachments.set(task, [a, b]);
  await ok(s.as(["report", "show", token]));
  expect(Object.keys(health())).toEqual(["metadata:a"]);
  await preview("a");
  expect(s.store.missingEvidence(s.captainId)).toEqual([]);
});
test("local report validates all files before posting and only serves verified declared bytes", async () => {
  const s = await reportHost();
  const { host } = s;
  const path = writeDrive(host, "uploads", "a.json", "{}");
  const empty = writeDrive(host, "uploads", "empty", "");
  const html = writeDrive(host, "uploads", "x.html", "<script>");
  const png = writeDrive(host, "uploads", "proof.png", "placeholder");
  await fail(s.report("Final: done", ["--attach", path, "--file", empty]), "Empty");
  await fail(
    s.report("Final: done", Array.from({ length: 13 }, () => ["--attach", path]).flat()),
    "12",
  );
  expect(s.reports()).toHaveLength(0);
  const { readFileSync } = await import("node:fs");
  host.harness.inspection.sdk.stub("files.read", async (a: { path: string }) =>
    a.path === png
      ? {
          path: a.path,
          sha256: "",
          sizeBytes: 8,
          contentEncoding: "base64",
          content: "iVBORw0KGgo=",
        }
      : { contentEncoding: "utf8", content: readFileSync(a.path, "utf8") },
  );
  await ok(s.report("Final: done", ["--attach", path, "--attach", html, "--file", png]));
  const token = s.reports()[0]!.token!;
  await ok(s.as(["report", "show", token]));
  const ids = JSON.parse(s.store.reportByToken(s.captainId, token)!.declared!) as string[];
  const get = (id: string, t = token) =>
    host
      .currentHarness()
      .behavior.fetchHttp(
        "GET",
        "/evidence?" + new URLSearchParams({ captainId: s.captainId, token: t, id }),
      );
  for (const id of ids) {
    const result = await get(id);
    expect(result.status).toBe(200);
    expect(result.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(result.headers.get("Content-Disposition")).toMatch(
      id === ids[2] ? /^inline/u : /^attachment; filename=/u,
    );
    if (id === ids[1]) expect(result.headers.get("Content-Type")).toBe("application/octet-stream");
  }
  expect((await get("../bad")).status).toBe(404);
  expect((await get(ids[0]!, "other")).status).toBe(404);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    join(host.bb.storage.experimental_directory(), "evidence", token, ids[0] + ".bin"),
    "[]",
  );
  expect((await get(ids[0]!)).status).toBe(404);
});

test("pruning expires old reports and removes the oldest excess without evicting the current report", async () => {
  const { host } = await reportHost();
  const { mirror, prune } = await import("./evidence-store.ts");
  const { utimes, truncate, readdir } = await import("node:fs/promises");
  const root = join(host.bb.storage.experimental_directory(), "evidence");
  for (const token of ["expired", "large", "current", "recent"]) {
    await mirror(host.bb, token, "one", "proof.txt", Buffer.from("proof"), 0);
  }
  await utimes(join(root, "expired"), 0, 0);
  await utimes(join(root, "current"), 0, 0);
  await utimes(join(root, "large"), Date.now() / 1000 - 3600, Date.now() / 1000 - 3600);
  await truncate(join(root, "large", "one.bin"), 256 * 1024 * 1024);
  await prune(host.bb, "current");
  expect((await readdir(root)).sort()).toEqual(["current", "recent"]);
});
test.each(["retry", "preview"])("v1 retention after pruning: %s", async (action) => {
  const s = await reportHost();
  const path = writeDrive(s.host, "uploads", "proof.txt", "hello");
  const post = () => s.report("Final: proof", ["--attach", path]);
  await ok(post());
  await ok(post());
  expect(s.tasks.comments).toHaveLength(1);
  const token = s.reports()[0]!.token!;
  const id = JSON.parse(s.store.reportByToken(s.captainId, token)!.declared!)[0];
  const preview = () => s.rpc("reportPreview", { captainId: s.captainId, token, id });
  expect(await preview()).toMatchObject({ kind: "file", reason: "not-image" });
  const { utimes, readdir } = await import("node:fs/promises");
  await utimes(join(s.host.bb.storage.experimental_directory(), "evidence", token), 0, 0);
  await (await import("./evidence-store.ts")).prune(s.host.bb, "next");
  if (action === "retry") {
    await ok(post());
    expect(s.reports()).toHaveLength(1);
    expect(await readdir(join(s.host.bb.storage.experimental_directory(), "evidence"))).toEqual([]);
    expect(s.tasks.comments).toHaveLength(1);
  } else {
    const row = s.store.reportByToken(s.captainId, token)!;
    for (const key of ["metadata", "download", "preview"])
      s.store.evidenceError(row.id, "stale", key + ":" + id);
    expect(await preview()).toEqual({
      kind: "file",
      reason: "unavailable",
      fileName: "proof.txt",
      mime: "text/plain",
      size: null,
      url: null,
    });
    await s.rpc("reportPreviewResult", {
      captainId: s.captainId,
      token,
      id,
      loaded: false,
      reason: "HTTP 404",
    });
    expect(s.store.reportByToken(s.captainId, token)!.evidenceError).toBeNull();
  }
});
test.each([false, true])("lost attachment reply eviction %s", async (evict) => {
  const s = await reportHost();
  const path = writeDrive(s.host, "uploads", "proof.txt", "hello");
  const post = () => s.report("Final: proof", ["--attach", path]);
  s.tasks.onComment = () => {
    throw Error("reply lost");
  };
  await fail(post());
  s.tasks.onComment = undefined;
  expect(s.tasks.comments).toHaveLength(1);
  const { utimes, readdir } = await import("node:fs/promises");
  const root = s.host.bb.storage.experimental_directory() + "/evidence";
  const token = (await readdir(root))[0]!;
  if (evict) {
    await utimes(join(root, token), 0, 0);
    await (await import("./evidence-store.ts")).prune(s.host.bb, "next");
    expect(await readdir(root)).toEqual([]);
  }
  await s.host.reload();
  await ok(post());
  const saved = s.host.server.store.reportByToken(s.captainId, token)!;
  expect(saved.commentId).toBe(s.tasks.comments[0]!.id);
  const [id] = JSON.parse(saved.declared!);
  expect(s.tasks.comments[0]!.body).toContain("Attachments: " + id + " proof.txt");
  expect(await readdir(join(root, token))).toContain(id + ".bin");
  expect(s.tasks.comments).toHaveLength(1);
});
