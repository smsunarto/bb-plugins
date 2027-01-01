// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { routinesTag, type RoutineRun } from "../core/routines.ts";
import type { RoutineRow, SaveRoutineResult } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";

const U = A.ui;
const { overview: tab } = await A.loadCaptainSlots();
beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const NOW = Date.now();
/** When the server takes a Test in these tests. */
const REQUESTED = NOW + 1_000;
let captains = 0;
/** A fresh Captain per test: the Routines UI state is kept per Captain for the page's life. */
const nextCaptain = () => `thr_captain${++captains}`;

const routine = (o: Partial<RoutineRow> = {}): RoutineRow =>
  A.makeRoutine({
    createdAt: NOW,
    updatedAt: NOW,
    automation: { enabled: true, nextRunAt: NOW + 3_600_000, lastRunAt: null },
    ...o,
  });
const makeRun = (o: Partial<RoutineRun> = {}): RoutineRun => ({
  id: 1,
  routineId: "r1",
  trigger: "test",
  status: "sent",
  reason: null,
  at: REQUESTED,
  ...o,
});
const skipped = (o: Partial<RoutineRun> = {}) =>
  makeRun({ trigger: "schedule", status: "skipped", reason: "previous run still queued", ...o });
const refusedSave = (reason: string, fix = "x", stale = false): SaveRoutineResult => ({
  ok: false,
  stale,
  blockers: [{ reason, fix }],
});
/** A routine as a save returns it: the view without the list's loading flag. */
const saved = (o: Partial<RoutineRow>) => {
  const { scheduleLoading: _, ...view } = routine(o);
  return view;
};
const fieldValue = (root: HTMLElement, label: string) => U.field(root, label).value;

const PRESETS = [
  {
    key: "unreviewed-work-digest",
    name: "Unreviewed work digest",
    description: "Weekdays at 4 PM: finished work still waiting on review or shipping.",
    cron: "0 16 * * 1-5",
    instruction: "List finished work waiting on review.",
  },
  {
    key: "monday-week-plan",
    name: "Monday week plan",
    description: "Mondays at 9 AM: last week's ships and three tasks to start next.",
    cron: "0 9 * * 1",
    instruction: "Write the week plan.",
  },
];

type RenderState = {
  routines: RoutineRow[];
  runs?: RoutineRun[];
  testRuns?: RoutineRun[];
  save?: (input: Record<string, unknown>) => SaveRoutineResult | Promise<SaveRoutineResult>;
  /** routineAction refuses with this message. */
  refuse?: string;
};

async function renderRoutines(input: Partial<RenderState> = {}, captainId = nextCaptain()) {
  const state: RenderState = { routines: [], ...input };
  const slot = A.renderCaptainOverview(tab, {
    threadId: captainId,
    rpc: {
      captains: () => ({ ids: [captainId] }),
      asks: () => ({ items: [] }),
      tasks: () => A.EMPTY_TASKS,
      drive: () => A.EMPTY_DRIVE,
      routines: () => ({ routines: state.routines, serverTimezone: "UTC" }),
      routinePresets: () => ({ presets: PRESETS }),
      routineRuns: (arg: { runId?: string }) => {
        if (arg.runId === undefined) return { runs: state.runs ?? [] };
        const found = (state.testRuns ?? state.runs)?.find((r) => r.automationRunId === arg.runId);
        return { runs: found ? [found] : [] };
      },
      routineAction: (arg: { routineId: string; action: string }) => {
        if (state.refuse !== undefined) throw new Error(state.refuse);
        if (arg.action === "delete")
          state.routines = state.routines.filter((e) => e.id !== arg.routineId);
        return { runId: arg.action === "run" ? "arun_1" : null, requestedAt: REQUESTED };
      },
      saveRoutine: (arg: Record<string, unknown>) =>
        state.save?.(arg) ?? {
          ok: true,
          routine: saved({ id: "r9", name: String((arg.routine as { name: string }).name) }),
        },
    },
  });
  const section = await slot.findByRole("region", { name: "Routines" });
  const q = within(section);
  const rpcOf = (m: string) => U.inputsOf(slot, m);
  const expectCall = (m: string, expected: unknown) =>
    waitFor(() => expect(rpcOf(m)).toContainEqual(expected));
  const expectSave = (match: Record<string, unknown>) =>
    expectCall("saveRoutine", expect.objectContaining(match));
  const refresh = () => slot.behavior.experimental_invalidateRpc([routinesTag(captainId)]);
  const expectFormClosed = () => waitFor(() => expect(q.queryByRole("form")).toBeNull());
  const toggleSection = () => U.clickBtn(section, /^Routines/u);
  const openRow = async (name = "Stalled crew sweep") => (
    await U.clickFound(q, new RegExp(name, "u")),
    U.findId(q, "captain-routine-panel")
  );
  const openNew = async () => (
    await U.clickFound(q, "New routine"),
    q.findByRole("form", { name: "New routine" })
  );
  const submitNew = async (name: string, instruction: string) => {
    const form = await openNew();
    U.setField(form, "Name", name);
    U.setField(form, "Instruction", instruction);
    U.clickBtn(form, "Create routine");
    return form;
  };
  const openEdit = async (name = "Stalled crew sweep") => (
    await openRow(name),
    await U.clickFound(q, "Edit"),
    q.findByRole("form", { name: `Edit ${name}` })
  );
  return {
    captainId,
    section,
    q,
    state,
    rpcOf,
    expectCall,
    expectSave,
    refresh,
    expectFormClosed,
    toggleSection,
    openRow,
    openNew,
    submitNew,
    openEdit,
  };
}

const renderOne = (o: Partial<RoutineRow> = {}, extra: Partial<RenderState> = {}) =>
  renderRoutines({ routines: [routine(o)], ...extra });

test.each([
  [
    "a row Automations did not answer says Schedule unavailable, its switch off, with Retry",
    {
      automation: null,
      automationError: "Schedule unavailable: bb Automations did not answer in time",
    },
    "Schedule unavailable",
    true,
  ],
] as [string, Partial<RoutineRow>, string, boolean][])(
  "%s",
  async (_name, patch, label, openForRetry) => {
    const { q, openRow } = await renderOne(patch);
    await q.findByText(label);
    expect((q.getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
    if (openForRetry) {
      await openRow();
      await q.findByText(/did not answer in time/u);
      q.getByRole("button", { name: "Retry" });
    }
  },
);

test("Test shows requested until its run is recorded, then that run's result", async () => {
  // An older test run must not count as this one's result.
  const { state, refresh, openRow } = await renderOne({}, { runs: [makeRun({ at: NOW })] });
  const panel = await openRow();
  U.clickBtn(panel, "Test run · starts agent");
  const outcome = await U.findId(panel, "captain-routine-test");
  expect(outcome.textContent).toBe("Test requested · waiting for it to reach the Captain");

  state.runs = [makeRun({ id: 9, automationRunId: "arun_other" }), ...(state.runs ?? [])];
  await refresh();
  await within(panel).findByText(/Test · Sent/u, { selector: "li:nth-child(2)" });
  expect(outcome.textContent).toBe("Test requested · waiting for it to reach the Captain");

  state.runs = [
    skipped({ id: 2, trigger: "test", automationRunId: "arun_1" }),
    ...(state.runs ?? []),
  ];
  await refresh();
  await waitFor(() =>
    expect(U.byId(panel, "captain-routine-test").textContent).toBe(
      "Test skipped: previous run still queued",
    ),
  );
});

test("Delete asks first, then removes the routine", async () => {
  const { section, q, rpcOf, expectCall, openRow } = await renderOne();
  await openRow();
  await U.clickFound(q, "Delete");
  expect(rpcOf("routineAction")).toEqual([]);
  U.clickBtn(section, "Delete routine");
  await q.findByText(/Ask the Captain to set a routine/u);
  await expectCall("routineAction", expect.objectContaining({ routineId: "r1", action: "delete" }));
});

test("Edit prefills custom cron or one-shot time to the ms, and saves by id", async () => {
  const { captainId, expectSave, openEdit } = await renderOne({
    schedule: { cron: "30 8 1 * *", timezone: "Asia/Tokyo" },
    when: "Monthly on the 1st at 8:30 AM",
  });
  const form = await openEdit();
  expect([fieldValue(form, "Time zone"), fieldValue(form, "Cron")]).toEqual([
    "Asia/Tokyo",
    "30 8 1 * *",
  ]);
  const words = U.byId(form, "captain-routine-words");
  expect(words.textContent).toBe("When to run · Monthly on the 1st at 8:30 AM (Asia/Tokyo)");
  U.setField(form, "Cron", "*/5 * * * *");
  expect(words.textContent).toMatch(/runs 5 minutes apart/u);
  U.setField(form, "Cron", "0 9 * * 1");
  expect(words.textContent).toBe("When to run · Every Monday at 9:00 AM (Asia/Tokyo)");
  U.clickBtn(form, "Save");
  await expectSave({
    captainId,
    routineId: "r1",
    routine: expect.objectContaining({ schedule: { cron: "0 9 * * 1", timezone: "Asia/Tokyo" } }),
  });
  cleanup();

  // Off the whole minute, as `--in 90m` makes it.
  const at = NOW + 2 * 3_600_000 + 12_345;
  const once = await renderOne({ schedule: { at }, when: "Once" });
  const onceForm = await once.openEdit();
  U.setField(onceForm, "Name", "Renamed");
  U.clickBtn(onceForm, "Save");
  await once.expectSave({
    routineId: "r1",
    routine: expect.objectContaining({ name: "Renamed", schedule: { at } }),
  });
});

test("a closed row shows its last run, and a refused switch says why under the closed row", async () => {
  const { q } = await renderOne(
    { lastRun: skipped({ id: 3, at: NOW - 60_000 }) },
    { refuse: "bb Automations did not take it: plugin automations is not running" },
  );
  await q.findByText(/^Last run .* · Skipped: previous run still queued$/u);
  fireEvent.click(q.getByRole("switch", { name: /Stalled crew sweep/u }));
  expect((await q.findByRole("alert")).textContent).toMatch(/did not take it/u);
  expect(U.queryId(q, "captain-routine-panel")).toBeNull();
  await waitFor(() => expect(U.checked(q.getByRole("switch"))).toBe("true"));
});

test("a stale edit is refused with Reload, which starts again from the routine as it is", async () => {
  const { q, state, expectSave, refresh, openEdit } = await renderOne(
    {},
    { save: () => refusedSave("this routine changed elsewhere", "reload", true) },
  );
  const form = await openEdit();
  U.setField(form, "Name", "Renamed");
  U.clickBtn(form, "Save");
  await expectSave({ routineId: "r1", updatedAt: NOW });
  const alert = await within(form).findByRole("alert");
  U.hasText(alert, "changed elsewhere since you opened it");
  state.routines = [routine({ name: "Changed elsewhere", updatedAt: NOW + 5 })];
  await refresh();
  await waitFor(() => expect(q.queryByText("Changed elsewhere")).not.toBeNull());
  U.clickBtn(alert, "Reload");
  const reloaded = await q.findByRole("form", { name: "Edit Changed elsewhere" });
  expect(fieldValue(reloaded, "Name")).toBe("Changed elsewhere");
  expect(within(reloaded).queryByRole("alert")).toBeNull();
});

test.each([
  [
    "Escape cancels the form, and focus goes back to the Edit that opened it",
    true,
    "Edit",
    "Edit Stalled crew sweep",
  ],
  [
    "Cancel on a new routine returns focus to New routine, not the page",
    false,
    "New routine",
    "New routine",
  ],
] as const)("%s", async (_name, isEdit, triggerName, formName) => {
  const { q, expectFormClosed, openRow } = isEdit ? await renderOne() : await renderRoutines();
  if (isEdit) await openRow();
  const trigger = await U.findBtn(q, triggerName);
  trigger.focus();
  fireEvent.click(trigger);
  const form = await q.findByRole("form", { name: formName });
  if (isEdit) {
    const name = U.field(form, "Name");
    U.focused(name);
    U.key(name, "Escape");
  } else {
    const cancel = U.btn(form, "Cancel");
    cancel.focus();
    fireEvent.click(cancel);
  }
  await expectFormClosed();
  await waitFor(() =>
    isEdit
      ? U.focused(U.btn(q, "Edit"))
      : expect(
          U.attr(document.activeElement, "aria-label") ?? document.activeElement?.textContent,
        ).toMatch(/New routine/u),
  );
});

test("presets fill the New routine form without saving and hide any already-named routine", async () => {
  const first = await renderRoutines();
  U.clickBtn(await U.findId(first.q, "captain-routine-presets"), /Unreviewed work digest/u);
  const form = await first.q.findByRole("form", { name: "New routine" });
  expect(fieldValue(form, "Name")).toBe("Unreviewed work digest");
  expect(fieldValue(form, "Instruction")).toBe("List finished work waiting on review.");
  // Not one of the form's named schedules, so it opens as a custom cron to review.
  expect(fieldValue(form, "Cron")).toBe("0 16 * * 1-5");
  expect(first.rpcOf("saveRoutine")).toEqual([]);
  // A filled form takes the presets away.
  expect(U.queryId(first.q, "captain-routine-presets")).toBeNull();
  cleanup();

  const { q } = await renderOne({ name: "Monday week plan" });
  await q.findByText("Monday week plan");
  fireEvent.click(q.getAllByRole("button", { name: "New routine" })[0]!);
  const presets = await U.findId(q, "captain-routine-presets");
  expect(
    within(presets)
      .getAllByRole("button")
      .map((b) => b.dataset["routinePreset"]),
  ).toEqual(["unreviewed-work-digest"]);
});
