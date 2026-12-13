// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { routinesTag, type RoutineRun } from "../contract/routines.ts";
import type { RoutineRow, SaveRoutineResult } from "../contract/rpc.ts";
import {
  EMPTY_DRIVE,
  EMPTY_TASKS,
  deferred,
  loadCaptainSlots,
  makeRoutine,
  renderCaptainOverview,
} from "../../test/app-fixtures.ts";

const { overview: tab } = await loadCaptainSlots();

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const NOW = Date.now();
/** When the server takes a Test in these tests. */
const REQUESTED = NOW + 1_000;
let captains = 0;
/** A fresh Captain per test: the Routines UI state is kept per Captain for the page's life. */
const nextCaptain = () => `thr_captain${++captains}`;

const routine = (overrides: Partial<RoutineRow> = {}): RoutineRow =>
  makeRoutine({
    createdAt: NOW,
    updatedAt: NOW,
    automation: { enabled: true, nextRunAt: NOW + 3_600_000, lastRunAt: null },
    ...overrides,
  });

const makeRun = (overrides: Partial<RoutineRun> = {}): RoutineRun => ({
  id: 1,
  routineId: "r1",
  trigger: "test",
  status: "sent",
  reason: null,
  at: REQUESTED,
  ...overrides,
});

const skipped = (overrides: Partial<RoutineRun> = {}) =>
  makeRun({
    trigger: "schedule",
    status: "skipped",
    reason: "previous run still queued",
    ...overrides,
  });

const skippedRuns = (count: number, withReason = false) =>
  Array.from({ length: count }, (_, index) =>
    makeRun({
      id: index + 2,
      at: REQUESTED + index + 1,
      automationRunId: `arun_${index + 2}`,
      status: "skipped",
      ...(withReason ? { reason: `newer run ${index + 1}` } : {}),
    }),
  );

const refusedSave = (reason: string, fix = "x", stale = false): SaveRoutineResult => ({
  ok: false,
  stale,
  blockers: [{ reason, fix }],
});

/** A routine as a save returns it: the view without the list's loading flag. */
const saved = (overrides: Partial<RoutineRow>) => {
  const { scheduleLoading: _, ...view } = routine(overrides);
  return view;
};

const fieldValue = (root: HTMLElement, label: string) =>
  (within(root).getByLabelText(label) as HTMLInputElement | HTMLTextAreaElement).value;
const setField = (root: HTMLElement, label: string, value: string) =>
  fireEvent.change(within(root).getByLabelText(label), { target: { value } });
const clickBtn = (root: HTMLElement, name: string | RegExp) =>
  fireEvent.click(within(root).getByRole("button", { name }));
const checked = (el: Element) => el.getAttribute("aria-checked");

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
  const slot = renderCaptainOverview(tab, {
    threadId: captainId,
    rpc: {
      captains: () => ({ ids: [captainId] }),
      asks: () => ({ items: [] }),
      tasks: () => EMPTY_TASKS,
      drive: () => EMPTY_DRIVE,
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
          state.routines = state.routines.filter((each) => each.id !== arg.routineId);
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
  const rpcOf = (method: string) =>
    slot.inspection.rpcCalls.filter((call) => call.method === method).map((call) => call.input);
  const expectCall = (method: string, expected: unknown) =>
    waitFor(() => expect(rpcOf(method)).toContainEqual(expected));
  const expectSave = (match: Record<string, unknown>) =>
    expectCall("saveRoutine", expect.objectContaining(match));
  const refresh = () => slot.behavior.experimental_invalidateRpc([routinesTag(captainId)]);
  const expectFormClosed = () => waitFor(() => expect(q.queryByRole("form")).toBeNull());
  const toggleSection = () => clickBtn(section, /^Routines/u);
  const openRow = async (name = "Stalled crew sweep") => {
    fireEvent.click(await q.findByRole("button", { name: new RegExp(name, "u") }));
    return q.findByTestId("captain-routine-panel");
  };
  const openNew = async () => {
    fireEvent.click(await q.findByRole("button", { name: "New routine" }));
    return q.findByRole("form", { name: "New routine" });
  };
  const submitNew = async (name: string, instruction: string) => {
    const form = await openNew();
    setField(form, "Name", name);
    setField(form, "Instruction", instruction);
    clickBtn(form, "Create routine");
    return form;
  };
  const openEdit = async (name = "Stalled crew sweep") => {
    await openRow(name);
    fireEvent.click(await q.findByRole("button", { name: "Edit" }));
    return q.findByRole("form", { name: `Edit ${name}` });
  };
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

const renderOne = (overrides: Partial<RoutineRow> = {}, extra: Partial<RenderState> = {}) =>
  renderRoutines({ routines: [routine(overrides)], ...extra });

test("a row shows its schedule in words and next run, or Paused, with a switch", async () => {
  const { section, q } = await renderRoutines({ routines: [routine(), paused] });
  await q.findByText("Stalled crew sweep");
  expect(section.textContent).toContain("Routines2");
  expect(section.textContent).toMatch(/Every weekday at 9:00 AM · next /u);
  expect(checked(q.getByRole("switch", { name: "Stalled crew sweep: active" }))).toBe("true");
  expect(checked(q.getByRole("switch", { name: "Friday digest: paused" }))).toBe("false");
  expect(q.getByText(/^Paused · /u)).toBeTruthy();
});

test("the switch pauses at once, before the server answers", async () => {
  const { q, expectCall } = await renderOne();
  const toggle = await q.findByRole("switch", { name: /Stalled crew sweep/u });
  fireEvent.click(toggle);
  await waitFor(() => expect(checked(toggle)).toBe("false"));
  await expectCall("routineAction", expect.objectContaining({ routineId: "r1", action: "pause" }));
});

test("a row Automations did not answer says Schedule unavailable, its switch off, with Retry", async () => {
  const { q, openRow } = await renderOne({
    automation: null,
    automationError: "Schedule unavailable: bb Automations did not answer in time",
  });
  await q.findByText("Schedule unavailable");
  expect((q.getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
  await openRow();
  await q.findByText(/did not answer in time/u);
  q.getByRole("button", { name: "Retry" });
});

test("an opened routine shows its instruction, when to run and last runs", async () => {
  const { captainId, expectCall, openRow } = await renderOne(
    {},
    { runs: [makeRun({ id: 2, at: NOW - 60_000 }), skipped({ id: 1, at: NOW - 86_400_000 })] },
  );
  const panel = await openRow();
  expect(panel.textContent).toContain("InstructionNudge each crew thread stalled over two hours.");
  expect(panel.textContent).toContain("When to runEvery weekday at 9:00 AM · Europe/Berlin");
  await within(panel).findByText(/Test · Sent/u);
  expect(within(panel).getByText(/Scheduled · Skipped: previous run still queued/u)).toBeTruthy();
  await expectCall("routineRuns", { captainId, routineId: "r1", limit: 5 });
});

test("Test shows requested until its run is recorded, then that run's result", async () => {
  // An older test run must not count as this one's result.
  const { state, refresh, openRow } = await renderOne({}, { runs: [makeRun({ at: NOW })] });
  const panel = await openRow();
  clickBtn(panel, "Test run · starts agent");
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

test("a Test keeps its observed outcome after newer runs replace its history row", async () => {
  const { q, state, refresh, toggleSection, openRow } = await renderOne(
    {},
    { runs: [makeRun({ automationRunId: "arun_1" })] },
  );
  const panel = await openRow();
  clickBtn(panel, "Test run · starts agent");
  await within(panel).findByText(/^Test sent/u);

  state.runs = skippedRuns(5, true);
  await refresh();
  await within(panel).findByText(/Skipped: newer run 5/u);
  expect(within(panel).getByTestId("captain-routine-test").textContent).toMatch(/^Test sent/u);
  toggleSection();
  toggleSection();
  await q.findByText(/^Test sent/u);
});

test("reopening Routines finds the requested Test outside the visible history", async () => {
  const { captainId, q, state, expectCall, toggleSection, openRow } = await renderOne();
  await openRow();
  fireEvent.click(await q.findByRole("button", { name: "Test run · starts agent" }));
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
  fireEvent.click(await q.findByRole("button", { name: "Delete" }));
  expect(rpcOf("routineAction")).toEqual([]);
  clickBtn(section, "Delete routine");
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
  const create = within(form).getByRole("button", { name: "Create routine" }) as HTMLButtonElement;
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

test("Edit prefills the routine, shows a custom cron in words as typed, and saves by id", async () => {
  const { captainId, expectSave, openEdit } = await renderOne({
    schedule: { cron: "30 8 1 * *", timezone: "Asia/Tokyo" },
    when: "Monthly on the 1st at 8:30 AM",
  });
  const form = await openEdit();
  expect(fieldValue(form, "Time zone")).toBe("Asia/Tokyo");
  expect(fieldValue(form, "Cron")).toBe("30 8 1 * *");
  const words = within(form).getByTestId("captain-routine-words");
  expect(words.textContent).toBe("When to run · Monthly on the 1st at 8:30 AM (Asia/Tokyo)");
  setField(form, "Cron", "*/5 * * * *");
  expect(words.textContent).toMatch(/runs 5 minutes apart/u);
  setField(form, "Cron", "0 9 * * 1");
  expect(words.textContent).toBe("When to run · Every Monday at 9:00 AM (Asia/Tokyo)");
  clickBtn(form, "Save");
  await expectSave({
    captainId,
    routineId: "r1",
    routine: expect.objectContaining({ schedule: { cron: "0 9 * * 1", timezone: "Asia/Tokyo" } }),
  });
});

test("collapsing Routines while saving keeps the restored draft locked", async () => {
  const pending = deferred<SaveRoutineResult>();
  const { q, rpcOf, expectFormClosed, toggleSection, submitNew } = await renderOne(
    {},
    { save: () => pending.promise },
  );
  await submitNew("New sweep", "Sweep");
  toggleSection();
  toggleSection();
  const restored = await q.findByRole("form", { name: "New routine" });
  try {
    expect(within(restored).getByLabelText("Instruction").matches(":disabled")).toBe(true);
    expect(within(restored).getByRole("button", { name: "Saving…" }).matches(":disabled")).toBe(
      true,
    );
    expect(rpcOf("saveRoutine")).toHaveLength(1);
  } finally {
    pending.resolve({ ok: true, routine: saved({ id: "r9", name: "New sweep" }) });
  }
  await expectFormClosed();
});

test("the form keeps its text, focus and caret when bb remounts the tab", async () => {
  const { captainId, openNew } = await renderRoutines();
  const instruction = within(await openNew()).getByLabelText("Instruction") as HTMLTextAreaElement;
  instruction.focus();
  fireEvent.change(instruction, { target: { value: "Half typed" } });
  instruction.setSelectionRange(4, 4);
  fireEvent.select(instruction);
  cleanup();

  const restored = (await (
    await renderRoutines({}, captainId)
  ).q.findByLabelText("Instruction")) as HTMLTextAreaElement;
  expect(restored.value).toBe("Half typed");
  await waitFor(() => expect(document.activeElement).toBe(restored));
  expect(restored.selectionStart).toBe(4);
});

test("a closed row shows its last run, a failure in red", async () => {
  const { q } = await renderOne({ lastRun: skipped({ id: 3, at: NOW - 60_000 }) });
  await q.findByText(/^Last run .* · Skipped: previous run still queued$/u);
});

test("a refused switch says why under the closed row", async () => {
  const { q } = await renderOne(
    {},
    { refuse: "bb Automations did not take it: plugin automations is not running" },
  );
  fireEvent.click(await q.findByRole("switch", { name: /Stalled crew sweep/u }));
  expect((await q.findByRole("alert")).textContent).toMatch(/did not take it/u);
  expect(q.queryByTestId("captain-routine-panel")).toBeNull();
  await waitFor(() => expect(checked(q.getByRole("switch"))).toBe("true"));
});

test("editing a one-shot's name sends its stored time back to the millisecond", async () => {
  // Off the whole minute, as `--in 90m` makes it.
  const at = NOW + 2 * 3_600_000 + 12_345;
  const { expectSave, openEdit } = await renderOne({ schedule: { at }, when: "Once" });
  const form = await openEdit();
  setField(form, "Name", "Renamed");
  clickBtn(form, "Save");
  await expectSave({
    routineId: "r1",
    routine: expect.objectContaining({ name: "Renamed", schedule: { at } }),
  });
});

test("a row whose live schedule is still loading shows its words, its switch waiting", async () => {
  const { q } = await renderOne({ automation: null, scheduleLoading: true });
  await q.findByText("Every weekday at 9:00 AM · loading schedule…");
  expect((q.getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
});

test("a stale edit is refused with Reload, which starts again from the routine as it is", async () => {
  const { q, state, expectSave, refresh, openEdit } = await renderOne(
    {},
    { save: () => refusedSave("this routine changed elsewhere", "reload", true) },
  );
  const form = await openEdit();
  setField(form, "Name", "Renamed");
  clickBtn(form, "Save");
  await expectSave({ routineId: "r1", updatedAt: NOW });
  const alert = await within(form).findByRole("alert");
  expect(alert.textContent).toContain("changed elsewhere since you opened it");
  state.routines = [routine({ name: "Changed elsewhere", updatedAt: NOW + 5 })];
  await refresh();
  await waitFor(() => expect(q.queryByText("Changed elsewhere")).not.toBeNull());
  clickBtn(alert, "Reload");
  const reloaded = await q.findByRole("form", { name: "Edit Changed elsewhere" });
  expect(fieldValue(reloaded, "Name")).toBe("Changed elsewhere");
  expect(within(reloaded).queryByRole("alert")).toBeNull();
});

test("a save that finishes after its draft was replaced leaves the new draft alone", async () => {
  const pending = deferred<SaveRoutineResult>();
  const { q, submitNew } = await renderRoutines({ save: () => pending.promise });
  clickBtn(await submitNew("Draft A", "A"), "Cancel");
  fireEvent.click(q.getAllByRole("button", { name: "New routine" })[0]!);
  setField(await q.findByRole("form", { name: "New routine" }), "Name", "Draft B");
  pending.resolve({ ok: true, routine: saved({ id: "r9", name: "Draft A" }) });
  await new Promise((settle) => setTimeout(settle, 50));
  expect(fieldValue(q.getByRole("form", { name: "New routine" }), "Name")).toBe("Draft B");
});

test("a refused save shows the server's reasons and keeps what was typed", async () => {
  const reason = 'routine r1 is already named "Stalled crew sweep"';
  const { q, submitNew } = await renderOne(
    {},
    { save: () => refusedSave(reason, "pick another --name") },
  );
  await q.findByText("Stalled crew sweep");
  const form = await submitNew("Stalled crew sweep", "Again.");
  expect((await within(form).findByRole("alert")).textContent).toBe(`Not saved · ${reason}`);
  expect(fieldValue(form, "Name")).toBe("Stalled crew sweep");
});

test.each([
  [
    "a refusal stays with its draft when bb remounts the tab",
    "a Captain has at most 20 routines",
    "remove one",
    "One more",
    true,
  ],
  [
    "editing a field clears the last refusal",
    'routine r1 is already named "Sweep"',
    "rename",
    "Sweep",
    false,
  ],
] as const)("%s", async (_name, reason, fix, title, remount) => {
  const state: Partial<RenderState> = { save: () => refusedSave(reason, fix) };
  const { captainId, submitNew } = await renderRoutines(state);
  const form = await submitNew(title, "x");
  await within(form).findByRole("alert");
  if (remount) {
    cleanup();
    expect((await (await renderRoutines(state, captainId)).q.findByRole("alert")).textContent).toBe(
      `Not saved · ${reason}`,
    );
  } else {
    setField(form, "Name", "Sweep 2");
    await waitFor(() => expect(within(form).queryByRole("alert")).toBeNull());
  }
});

test("typing in the form re-renders no row", async () => {
  const many = Array.from({ length: 20 }, (_, i) =>
    routine({ id: `r${i + 1}`, name: `Routine ${i + 1}` }),
  );
  const { q, openNew } = await renderRoutines({ routines: many });
  await q.findByText("Routine 20");
  const form = await openNew();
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

test("the form's fields lock while its save is on its way", async () => {
  const pending = deferred<SaveRoutineResult>();
  const { submitNew } = await renderRoutines({ save: () => pending.promise });
  const instruction = within(await submitNew("Sweep", "x")).getByLabelText("Instruction");
  await waitFor(() => expect(instruction.closest("fieldset")?.disabled).toBe(true));
  pending.resolve(refusedSave("refused"));
  await waitFor(() => expect(instruction.closest("fieldset")?.disabled).toBe(false));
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
  const trigger = await q.findByRole("button", { name: triggerName });
  trigger.focus();
  fireEvent.click(trigger);
  const form = await q.findByRole("form", { name: formName });
  if (isEdit) {
    const name = within(form).getByLabelText("Name");
    expect(document.activeElement).toBe(name);
    fireEvent.keyDown(name, { key: "Escape" });
  } else {
    const cancel = within(form).getByRole("button", { name: "Cancel" });
    cancel.focus();
    fireEvent.click(cancel);
  }
  await expectFormClosed();
  await waitFor(() =>
    isEdit
      ? expect(document.activeElement).toBe(q.getByRole("button", { name: "Edit" }))
      : expect(
          document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent,
        ).toMatch(/New routine/u),
  );
});

test("a preset fills the New routine form and saves nothing until Save", async () => {
  const { q, rpcOf } = await renderRoutines();
  clickBtn(await q.findByTestId("captain-routine-presets"), /Unreviewed work digest/u);
  const form = await q.findByRole("form", { name: "New routine" });
  expect(fieldValue(form, "Name")).toBe("Unreviewed work digest");
  expect(fieldValue(form, "Instruction")).toBe("List finished work waiting on review.");
  // Not one of the form's named schedules, so it opens as a custom cron to review.
  expect(fieldValue(form, "Cron")).toBe("0 16 * * 1-5");
  expect(rpcOf("saveRoutine")).toEqual([]);
  // A filled form takes the presets away.
  expect(q.queryByTestId("captain-routine-presets")).toBeNull();
});

test("a blank New routine form offers the presets, less any routine already named so", async () => {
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
