// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { routinesTag, type RoutineRun } from "../contract/routines.ts";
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
const skippedRuns = (count: number, withReason = false) =>
  Array.from({ length: count }, (_, i) =>
    makeRun({
      id: i + 2,
      at: REQUESTED + i + 1,
      automationRunId: `arun_${i + 2}`,
      status: "skipped",
      ...(withReason && { reason: `newer run ${i + 1}` }),
    }),
  );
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
const field = (root: HTMLElement, label: string) =>
  within(root).getByLabelText(label) as HTMLInputElement | HTMLTextAreaElement;
const fieldValue = (root: HTMLElement, label: string) => field(root, label).value;
const setField = (root: HTMLElement, label: string, value: string) =>
  U.change(field(root, label), value);

const paused = routine({
  id: "r2",
  name: "Friday digest",
  schedule: { cron: "0 16 * * 5", timezone: "UTC" },
  when: "Every Friday at 4:00 PM",
  automation: { enabled: false, nextRunAt: null, lastRunAt: null },
});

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
  const rpcOf = (m: string) =>
    slot.inspection.rpcCalls.filter((c) => c.method === m).map((c) => c.input);
  const expectCall = (m: string, expected: unknown) =>
    waitFor(() => expect(rpcOf(m)).toContainEqual(expected));
  const expectSave = (match: Record<string, unknown>) =>
    expectCall("saveRoutine", expect.objectContaining(match));
  const refresh = () => slot.behavior.experimental_invalidateRpc([routinesTag(captainId)]);
  const expectFormClosed = () => waitFor(() => expect(q.queryByRole("form")).toBeNull());
  const toggleSection = () => U.clickBtn(section, /^Routines/u);
  const openRow = async (name = "Stalled crew sweep") => (
    await U.clickFound(q, new RegExp(name, "u")),
    q.findByTestId("captain-routine-panel")
  );
  const openNew = async () => (
    await U.clickFound(q, "New routine"),
    q.findByRole("form", { name: "New routine" })
  );
  const submitNew = async (name: string, instruction: string) => {
    const form = await openNew();
    setField(form, "Name", name);
    setField(form, "Instruction", instruction);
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

test("a row shows its schedule in words and next run, or Paused, with a switch that pauses optimistically", async () => {
  const { section, q, expectCall } = await renderRoutines({ routines: [routine(), paused] });
  await q.findByText("Stalled crew sweep");
  U.hasText(section, "Routines2", /Every weekday at 9:00 AM · next /u);
  const active = q.getByRole("switch", { name: "Stalled crew sweep: active" });
  expect(U.checked(active)).toBe("true");
  expect(U.checked(q.getByRole("switch", { name: "Friday digest: paused" }))).toBe("false");
  expect(q.getByText(/^Paused · /u)).toBeTruthy();

  fireEvent.click(active);
  await waitFor(() => expect(U.checked(active)).toBe("false"));
  await expectCall("routineAction", expect.objectContaining({ routineId: "r1", action: "pause" }));
});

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
  [
    "a row whose live schedule is still loading shows its words, its switch waiting",
    { automation: null, scheduleLoading: true },
    "Every weekday at 9:00 AM · loading schedule…",
    false,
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

test("an opened routine shows its instruction, when to run and last runs", async () => {
  const { captainId, expectCall, openRow } = await renderOne(
    {},
    { runs: [makeRun({ id: 2, at: NOW - 60_000 }), skipped({ id: 1, at: NOW - 86_400_000 })] },
  );
  const panel = await openRow();
  U.hasText(
    panel,
    "InstructionNudge each crew thread stalled over two hours.",
    "When to runEvery weekday at 9:00 AM · Europe/Berlin",
  );
  await within(panel).findByText(/Test · Sent/u);
  expect(within(panel).getByText(/Scheduled · Skipped: previous run still queued/u)).toBeTruthy();
  await expectCall("routineRuns", { captainId, routineId: "r1", limit: 5 });
});

test("Test shows requested until its run is recorded, then that run's result", async () => {
  // An older test run must not count as this one's result.
  const { state, refresh, openRow } = await renderOne({}, { runs: [makeRun({ at: NOW })] });
  const panel = await openRow();
  U.clickBtn(panel, "Test run · starts agent");
  const outcome = await within(panel).findByTestId("captain-routine-test");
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
    expect(within(panel).getByTestId("captain-routine-test").textContent).toBe(
      "Test skipped: previous run still queued",
    ),
  );
});

test("Test keeps its observed outcome past history turnover, and reopening finds an off-page Test", async () => {
  const obs = await renderOne({}, { runs: [makeRun({ automationRunId: "arun_1" })] });
  const panel = await obs.openRow();
  U.clickBtn(panel, "Test run · starts agent");
  await within(panel).findByText(/^Test sent/u);
  obs.state.runs = skippedRuns(5, true);
  await obs.refresh();
  await within(panel).findByText(/Skipped: newer run 5/u);
  expect(within(panel).getByTestId("captain-routine-test").textContent).toMatch(/^Test sent/u);
  obs.toggleSection();
  obs.toggleSection();
  await obs.q.findByText(/^Test sent/u);
  cleanup();

  const { captainId, q, state, expectCall, toggleSection, openRow } = await renderOne();
  await openRow();
  await U.clickFound(q, "Test run · starts agent");
  await q.findByText(/^Test requested/u);
  toggleSection();
  expect(q.queryByTestId("captain-routine-test")).toBeNull();
  state.runs = skippedRuns(5);
  state.testRuns = [makeRun({ automationRunId: "arun_1" }), ...state.runs];
  toggleSection();
  await q.findByText(/^Test sent/u);
  await expectCall("routineRuns", { captainId, routineId: "r1", runId: "arun_1" });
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

test("the empty state's New routine opens the form; it creates with the browser's zone", async () => {
  const { captainId, expectCall, expectFormClosed, openNew } = await renderRoutines();
  const form = await openNew();
  expect(document.activeElement).toBe(within(form).getByLabelText("Name"));
  expect(within(form).getByTestId("captain-routine-words").textContent).toMatch(
    /^When to run · Every weekday at 9:00 AM \(/u,
  );
  const create = U.btn(form, "Create routine");
  expect(create.disabled).toBe(true);
  setField(form, "Name", "Sweep");
  setField(form, "Instruction", "Nudge stalled crew.");
  fireEvent.click(create);
  await expectCall("saveRoutine", {
    captainId,
    routine: {
      name: "Sweep",
      instruction: "Nudge stalled crew.",
      schedule: { cron: "0 9 * * 1-5", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    },
  });
  await expectFormClosed();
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
  const words = within(form).getByTestId("captain-routine-words");
  expect(words.textContent).toBe("When to run · Monthly on the 1st at 8:30 AM (Asia/Tokyo)");
  setField(form, "Cron", "*/5 * * * *");
  expect(words.textContent).toMatch(/runs 5 minutes apart/u);
  setField(form, "Cron", "0 9 * * 1");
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
  setField(onceForm, "Name", "Renamed");
  U.clickBtn(onceForm, "Save");
  await once.expectSave({
    routineId: "r1",
    routine: expect.objectContaining({ name: "Renamed", schedule: { at } }),
  });
});

test("in-flight saves lock fields across collapse, unlock on refusal, and ignore stale completions", async () => {
  const collapsePending = A.deferred<SaveRoutineResult>();
  const collapsed = await renderOne({}, { save: () => collapsePending.promise });
  await collapsed.submitNew("New sweep", "Sweep");
  collapsed.toggleSection();
  collapsed.toggleSection();
  const restored = await collapsed.q.findByRole("form", { name: "New routine" });
  try {
    expect(field(restored, "Instruction").matches(":disabled")).toBe(true);
    expect(U.btn(restored, "Saving…").matches(":disabled")).toBe(true);
    expect(collapsed.rpcOf("saveRoutine")).toHaveLength(1);
  } finally {
    collapsePending.resolve({ ok: true, routine: saved({ id: "r9", name: "New sweep" }) });
  }
  await collapsed.expectFormClosed();
  cleanup();

  const lockPending = A.deferred<SaveRoutineResult>();
  const locked = await renderRoutines({ save: () => lockPending.promise });
  const instruction = field(await locked.submitNew("Sweep", "x"), "Instruction");
  await waitFor(() => expect(instruction.closest("fieldset")?.disabled).toBe(true));
  lockPending.resolve(refusedSave("refused"));
  await waitFor(() => expect(instruction.closest("fieldset")?.disabled).toBe(false));
  cleanup();

  const stalePending = A.deferred<SaveRoutineResult>();
  const replaced = await renderRoutines({ save: () => stalePending.promise });
  U.clickBtn(await replaced.submitNew("Draft A", "A"), "Cancel");
  fireEvent.click(replaced.q.getAllByRole("button", { name: "New routine" })[0]!);
  setField(await replaced.q.findByRole("form", { name: "New routine" }), "Name", "Draft B");
  stalePending.resolve({ ok: true, routine: saved({ id: "r9", name: "Draft A" }) });
  await U.settle(50);
  expect(fieldValue(replaced.q.getByRole("form", { name: "New routine" }), "Name")).toBe("Draft B");
});

test("the form keeps its text, focus and caret on remount, and typing re-renders no row", async () => {
  const { captainId, openNew } = await renderRoutines();
  const instruction = field(await openNew(), "Instruction") as HTMLTextAreaElement;
  instruction.focus();
  U.change(instruction, "Half typed");
  instruction.setSelectionRange(4, 4);
  fireEvent.select(instruction);
  cleanup();

  const restored = (await (
    await renderRoutines({}, captainId)
  ).q.findByLabelText("Instruction")) as HTMLTextAreaElement;
  expect([restored.value, restored.selectionStart]).toEqual(["Half typed", 4]);
  await U.waitFocused(restored);
  cleanup();

  const many = Array.from({ length: 20 }, (_, i) =>
    routine({ id: `r${i + 1}`, name: `Routine ${i + 1}` }),
  );
  const rowsView = await renderRoutines({ routines: many });
  await rowsView.q.findByText("Routine 20");
  const form = await rowsView.openNew();
  // `format` is a getter on the prototype; count each read of it.
  const proto = Intl.DateTimeFormat.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, "format")!;
  let reads = 0;
  Object.defineProperty(proto, "format", {
    ...original,
    get(this: Intl.DateTimeFormat) {
      reads += 1;
      return original.get!.call(this);
    },
  });
  setField(form, "Name", "S");
  await waitFor(() => expect(fieldValue(form, "Name")).toBe("S"));
  // Each row formats its next run; none ran for a keystroke.
  Object.defineProperty(proto, "format", original);
  expect(reads).toBe(0);
});

test("a closed row shows its last run, and a refused switch says why under the closed row", async () => {
  const { q } = await renderOne(
    { lastRun: skipped({ id: 3, at: NOW - 60_000 }) },
    { refuse: "bb Automations did not take it: plugin automations is not running" },
  );
  await q.findByText(/^Last run .* · Skipped: previous run still queued$/u);
  fireEvent.click(q.getByRole("switch", { name: /Stalled crew sweep/u }));
  expect((await q.findByRole("alert")).textContent).toMatch(/did not take it/u);
  expect(q.queryByTestId("captain-routine-panel")).toBeNull();
  await waitFor(() => expect(U.checked(q.getByRole("switch"))).toBe("true"));
});

test("a stale edit is refused with Reload, which starts again from the routine as it is", async () => {
  const { q, state, expectSave, refresh, openEdit } = await renderOne(
    {},
    { save: () => refusedSave("this routine changed elsewhere", "reload", true) },
  );
  const form = await openEdit();
  setField(form, "Name", "Renamed");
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
    "a refused save shows the server's reasons and keeps what was typed",
    'routine r1 is already named "Stalled crew sweep"',
    "pick another --name",
    "Stalled crew sweep",
    "keep",
  ],
  [
    "a refusal stays with its draft when bb remounts the tab",
    "a Captain has at most 20 routines",
    "remove one",
    "One more",
    "remount",
  ],
  [
    "editing a field clears the last refusal",
    'routine r1 is already named "Sweep"',
    "rename",
    "Sweep",
    "clear",
  ],
] as const)("%s", async (_name, reason, fix, title, mode) => {
  const state: Partial<RenderState> = { save: () => refusedSave(reason, fix) };
  const { captainId, submitNew } =
    mode === "keep" ? await renderOne({}, state) : await renderRoutines(state);
  const form = await submitNew(title, "x");
  expect((await within(form).findByRole("alert")).textContent).toBe(`Not saved · ${reason}`);
  if (mode === "keep") {
    expect(fieldValue(form, "Name")).toBe(title);
  } else if (mode === "remount") {
    cleanup();
    expect((await (await renderRoutines(state, captainId)).q.findByRole("alert")).textContent).toBe(
      `Not saved · ${reason}`,
    );
  } else {
    setField(form, "Name", "Sweep 2");
    await waitFor(() => expect(within(form).queryByRole("alert")).toBeNull());
  }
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
    const name = within(form).getByLabelText("Name");
    expect(document.activeElement).toBe(name);
    U.key(name, "Escape");
  } else {
    const cancel = U.btn(form, "Cancel");
    cancel.focus();
    fireEvent.click(cancel);
  }
  await expectFormClosed();
  await waitFor(() =>
    isEdit
      ? expect(document.activeElement).toBe(U.btn(q, "Edit"))
      : expect(
          document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent,
        ).toMatch(/New routine/u),
  );
});

test("presets fill the New routine form without saving and hide any already-named routine", async () => {
  const first = await renderRoutines();
  U.clickBtn(await first.q.findByTestId("captain-routine-presets"), /Unreviewed work digest/u);
  const form = await first.q.findByRole("form", { name: "New routine" });
  expect(fieldValue(form, "Name")).toBe("Unreviewed work digest");
  expect(fieldValue(form, "Instruction")).toBe("List finished work waiting on review.");
  // Not one of the form's named schedules, so it opens as a custom cron to review.
  expect(fieldValue(form, "Cron")).toBe("0 16 * * 1-5");
  expect(first.rpcOf("saveRoutine")).toEqual([]);
  // A filled form takes the presets away.
  expect(first.q.queryByTestId("captain-routine-presets")).toBeNull();
  cleanup();

  const { q } = await renderOne({ name: "Monday week plan" });
  await q.findByText("Monday week plan");
  fireEvent.click(q.getAllByRole("button", { name: "New routine" })[0]!);
  const presets = await q.findByTestId("captain-routine-presets");
  expect(
    within(presets)
      .getAllByRole("button")
      .map((b) => b.dataset["routinePreset"]),
  ).toEqual(["unreviewed-work-digest"]);
});

test("Drive preview leaves the saved instruction visible", async () => {
  const instruction = "Read /storage/thr_old/file.md";
  const drivePreview = "Read drive:file.md";
  const { openRow } = await renderRoutines({ routines: [routine({ instruction, drivePreview })] });
  const panel = await openRow();
  expect(panel.textContent).toContain(instruction);
  expect(panel.textContent).toContain(drivePreview);
});
