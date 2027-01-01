import { run } from "../../test/run.ts";
import { Effect } from "effect";
import { expect, test, vi } from "vite-plus/test";
import {
  captainSession,
  fireRoutine,
  pendingInteraction,
  sentTo,
  seedCrewRole,
  wireRoutineRun,
  writeDrive,
  type FakeOptions,
} from "../../test/test-host.ts";
import { v2Session } from "../../test/tasks-v2-fake.ts";
import { NO_CREW_WORK } from "./routines.ts";

const STUCK = "Stuck crew cleanup";
const REBASE = "Rebase crew work";
const TASK = "BBP-1";
const SKIPPED = { state: "skipped", run: { reason: NO_CREW_WORK } };

async function sweepHost(options: FakeOptions = {}) {
  const session = await captainSession({ ...options, tasks: [TASK] });
  const { host, captainId } = session;
  const named = (name: string) =>
    host.server.store.routinesOf(captainId).find((routine) => routine.name === name)!;
  return {
    ...session,
    named,
    fire: (name: string) => fireRoutine(host, named(name).id, named(name).automationId!),
    wakes: () => sentTo(host, captainId).filter(({ text }) => text.startsWith("[captain] routine")),
    report: (thread: string, body: string) =>
      session.asJson(["report", TASK, "--body", body], thread),
    setTask: (status: string) => {
      host.tasks.tasks.find((task) => task.key === TASK)!.status = status;
    },
  };
}

test("with no crew both sweeps are skipped and recorded, and other defaults still run", async () => {
  const { host, captainId, named, fire, wakes } = await sweepHost();
  for (const name of [STUCK, REBASE]) {
    expect(await fire(name)).toMatchObject(SKIPPED);
    expect(host.server.store.routineRuns(named(name).id)).toMatchObject([
      { status: "skipped", trigger: "schedule", reason: NO_CREW_WORK },
    ]);
  }
  expect(wakes()).toEqual([]);
  expect(await fire("Backlog grooming")).toMatchObject({ state: "sent" });
  expect(sentTo(host, captainId).at(-1)?.text).toContain("Backlog grooming");
});

test("stuck crew cleanup is skipped while crew works or has reported Final:, on an open task", async () => {
  const { host, fire, dispatch, report, setTask } = await sweepHost();
  const thread = await dispatch(TASK);
  expect(await fire(STUCK)).toMatchObject(SKIPPED);
  await report(thread, "Final: done");
  host.updateThread(thread, { status: "idle" });
  expect(await fire(STUCK)).toMatchObject(SKIPPED);
  setTask("done");
  expect(await fire(STUCK)).toMatchObject({ state: "sent" });
});

test.each([
  ["errored", { status: "error" }],
  ["waiting on an interaction", { status: "active", hasPendingInteraction: true }],
  ["idle with no report", { status: "idle" }],
] as const)("stuck crew cleanup runs for crew %s", async (_, patch) => {
  const { host, captainId, fire, dispatch } = await sweepHost();
  const thread = await dispatch(TASK);
  // No report due: an idle thread reads as idle, not stalled.
  seedCrewRole(host.server.store, captainId, { threadId: thread });
  host.interactions.set(thread, [pendingInteraction(thread, "int_1")]);
  host.updateThread(thread, patch);
  expect(await fire(STUCK)).toMatchObject({ state: "sent" });
});

test("stuck crew cleanup runs for stalled crew and for a Blocked: report", async () => {
  const { host, fire, dispatch, report } = await sweepHost();
  const thread = await dispatch(TASK);
  host.updateThread(thread, { status: "idle" });
  expect(await fire(STUCK)).toMatchObject({ state: "sent" });
  await report(thread, "Blocked: Choose a target");
  expect(await fire(STUCK)).toMatchObject({ state: "sent" });
});

test("rebase crew work runs for an unfinished crew task, even after its crew is archived", async () => {
  const { host, fire, dispatch, setTask } = await sweepHost();
  const thread = await dispatch(TASK);
  host.updateThread(thread, { archivedAt: 1 });
  setTask("in_review");
  expect(await fire(REBASE)).toMatchObject({ state: "sent" });
  setTask("done");
  expect(await fire(REBASE)).toMatchObject(SKIPPED);
});

test("rebase crew work runs for a live checkout alone", async () => {
  const { host, captainId, fire } = await sweepHost();
  writeDrive(host, captainId, "repos/BBP.md", "Repo: a/b\nLive checkout: ~/git/b\n");
  expect(await fire(REBASE)).toMatchObject({ state: "sent" });
});

test("test runs and edited sweeps always run", async () => {
  const { host, named, fire } = await sweepHost();
  wireRoutineRun(host);
  await run(host.server.routines.act(named(STUCK), "run"));
  await vi.waitFor(() =>
    expect(host.server.store.routineRuns(named(STUCK).id)).toMatchObject([
      { status: "sent", trigger: "test" },
    ]),
  );
  await run(host.server.routines.update(named(REBASE), { instruction: "Report every checkout." }));
  expect(await fire(REBASE)).toMatchObject({ state: "sent" });
});

test("both sweeps read Linear tasks", async () => {
  const { host, captainId, store, v2, dispatch, ok } = await v2Session();
  const fire = (name: string) => {
    const routine = store.routinesOf(captainId).find((row) => row.name === name)!;
    return fireRoutine(host, routine.id, routine.automationId!);
  };
  const thread = await dispatch("BBP-3");
  expect(await fire(STUCK)).toMatchObject(SKIPPED);
  expect(await fire(REBASE)).toMatchObject({ state: "sent" });
  await ok(["report", "BBP-3", "--body", "Final: done"], thread);
  host.updateThread(thread, { status: "idle" });
  expect(await fire(STUCK)).toMatchObject(SKIPPED);
  await ok(["task", "status", "BBP-3", "done"]);
  expect(v2.tasks.find((row) => row.key === "BBP-3")).toMatchObject({ status: "done" });
  expect(await fire(STUCK)).toMatchObject({ state: "sent" });
  expect(await fire(REBASE)).toMatchObject(SKIPPED);
});

test("a task the read leaves out sends the wake", async () => {
  const { host, fire, dispatch, report, setTask } = await sweepHost();
  const thread = await dispatch(TASK);
  await report(thread, "Final: done");
  host.updateThread(thread, { archivedAt: 1 });
  setTask("done");
  expect(await fire(REBASE)).toMatchObject(SKIPPED);
  host.updateThread(thread, { archivedAt: null, status: "idle" });
  const read = vi.spyOn(host.server.issues, "read").mockReturnValue(Effect.succeed([]));
  expect(await fire(STUCK)).toMatchObject({ state: "sent" });
  expect(await fire(REBASE)).toMatchObject({ state: "sent" });
  expect(read).toHaveBeenCalledTimes(2);
});

test("a crew read that fails or hangs sends the wake", async () => {
  const { host, fire } = await sweepHost({ threadDeadlineMs: 20 });
  const read = vi.spyOn(host.server.issues, "read");
  read.mockReturnValueOnce(Effect.fail(new Error("Tasks is down")));
  expect(await fire(STUCK)).toMatchObject({ state: "sent" });
  read.mockReturnValueOnce(Effect.never);
  expect(await fire(REBASE)).toMatchObject({ state: "sent" });
});
