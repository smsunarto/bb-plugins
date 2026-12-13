// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { routinesTag, type RoutineRun } from "../contract/routines.ts";
import { captainContract, type RoutineRow, type SaveRoutineResult } from "../contract/rpc.ts";
import {
  EMPTY_DRIVE,
  EMPTY_TASKS,
  deferred,
  loadCaptainSlots,
  makeRoutine,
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

async function openRow(section: HTMLElement, name = "Stalled crew sweep") {
  fireEvent.click(await within(section).findByRole("button", { name: new RegExp(name, "u") }));
  return within(section).findByTestId("captain-routine-panel");
}

async function openNewRoutine(section: HTMLElement) {
  fireEvent.click(await within(section).findByRole("button", { name: "New routine" }));
  return within(section).findByRole("form", { name: "New routine" });
}

async function submitNewRoutine(section: HTMLElement, name: string, instruction: string) {
  const form = await openNewRoutine(section);
  fireEvent.change(within(form).getByLabelText("Name"), { target: { value: name } });
  fireEvent.change(within(form).getByLabelText("Instruction"), { target: { value: instruction } });
  fireEvent.click(within(form).getByRole("button", { name: "Create routine" }));
  return form;
}

async function openEditRoutine(section: HTMLElement, name = "Stalled crew sweep") {
  await openRow(section, name);
  fireEvent.click(await within(section).findByRole("button", { name: "Edit" }));
  return within(section).findByRole("form", { name: `Edit ${name}` });
}

const paused = routine({
  id: "r2",
  name: "Friday digest",
  schedule: { cron: "0 16 * * 5", timezone: "UTC" },
  when: "Every Friday at 4:00 PM",
  automation: { enabled: false, nextRunAt: null, lastRunAt: null },
});

type Calls = { method: string; input: Record<string, unknown> }[];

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

async function renderRoutines(state: RenderState, captainId = nextCaptain()) {
  const calls: Calls = [];
  const log = (method: string, input: unknown) =>
    calls.push({ method, input: input as Record<string, unknown> });
  const slot = renderSlot(tab as never, { threadId: captainId, environment: null } as never, {
    experimental_rpcContract: captainContract,
    pluginId: "captain",
    rpc: {
      captains: () => ({ ids: [captainId] }),
      asks: () => ({ items: [] }),
      tasks: () => EMPTY_TASKS,
      drive: () => EMPTY_DRIVE,
      routines: () => ({ routines: state.routines, serverTimezone: "UTC" }),
      routinePresets: () => ({ presets: PRESETS }),
      routineRuns: (input: { runId?: string }) => {
        log("routineRuns", input);
        if (input.runId !== undefined) {
          const found = (state.testRuns ?? state.runs)?.find(
            (run) => run.automationRunId === input.runId,
          );
          return { runs: found === undefined ? [] : [found] };
        }
        return { runs: state.runs ?? [] };
      },
      routineAction: (input: { routineId: string; action: string }) => {
        log("routineAction", input);
        if (state.refuse !== undefined) throw new Error(state.refuse);
        if (input.action === "delete")
          state.routines = state.routines.filter((each) => each.id !== input.routineId);
        return { runId: input.action === "run" ? "arun_1" : null, requestedAt: REQUESTED };
      },
      saveRoutine: (input: Record<string, unknown>) => {
        log("saveRoutine", input);
        return (
          state.save?.(input) ?? {
            ok: true,
            routine: saved({ id: "r9", name: String((input.routine as { name: string }).name) }),
          }
        );
      },
    } as never,
  });
  const section = await slot.findByRole("region", { name: "Routines" });
  return { captainId, slot, calls, section, state };
}

test("a row shows its schedule in words and next run, or Paused, with a switch", async () => {
  const { section } = await renderRoutines({ routines: [routine(), paused] });
  await within(section).findByText("Stalled crew sweep");
  expect(section.textContent).toContain("Routines2");
  expect(section.textContent).toMatch(/Every weekday at 9:00 AM · next /u);
  expect(
    within(section)
      .getByRole("switch", { name: "Stalled crew sweep: active" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  expect(
    within(section)
      .getByRole("switch", { name: "Friday digest: paused" })
      .getAttribute("aria-checked"),
  ).toBe("false");
  expect(within(section).getByText(/^Paused · /u)).toBeTruthy();
});

test("the switch pauses at once, before the server answers", async () => {
  const { section, calls } = await renderRoutines({ routines: [routine()] });
  const toggle = await within(section).findByRole("switch", { name: /Stalled crew sweep/u });
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  await waitFor(() =>
    expect(calls).toContainEqual({
      method: "routineAction",
      input: expect.objectContaining({ routineId: "r1", action: "pause" }),
    }),
  );
});

test("a row Automations did not answer says Schedule unavailable, its switch off, with Retry", async () => {
  const { section } = await renderRoutines({
    routines: [
      routine({
        automation: null,
        automationError: "Schedule unavailable: bb Automations did not answer in time",
      }),
    ],
  });
  await within(section).findByText("Schedule unavailable");
  expect((within(section).getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
  await openRow(section);
  await within(section).findByText(/did not answer in time/u);
  within(section).getByRole("button", { name: "Retry" });
});

test("an opened routine shows its instruction, when to run and last runs", async () => {
  const { captainId, section, calls } = await renderRoutines({
    routines: [routine()],
    runs: [
      makeRun({ id: 2, at: NOW - 60_000 }),
      makeRun({
        id: 1,
        trigger: "schedule",
        status: "skipped",
        reason: "previous run still queued",
        at: NOW - 86_400_000,
      }),
    ],
  });
  const panel = await openRow(section);
  expect(panel.textContent).toContain("InstructionNudge each crew thread stalled over two hours.");
  expect(panel.textContent).toContain("When to runEvery weekday at 9:00 AM · Europe/Berlin");
  await within(panel).findByText(/Test · Sent/u);
  expect(within(panel).getByText(/Scheduled · Skipped: previous run still queued/u)).toBeTruthy();
  expect(calls).toContainEqual({
    method: "routineRuns",
    input: { captainId, routineId: "r1", limit: 5 },
  });
});

test("Test shows requested until its run is recorded, then that run's result", async () => {
  const { captainId, section, slot, state } = await renderRoutines({
    routines: [routine()],
    // An older test run must not count as this one's result.
    runs: [makeRun({ at: NOW })],
  });
  const panel = await openRow(section);
  fireEvent.click(within(panel).getByRole("button", { name: "Test run · starts agent" }));
  const outcome = await within(panel).findByTestId("captain-routine-test");
  expect(outcome.textContent).toBe("Test requested · waiting for it to reach the Captain");

  state.runs = [makeRun({ id: 9, automationRunId: "arun_other" }), ...(state.runs ?? [])];
  await slot.behavior.experimental_invalidateRpc([routinesTag(captainId)]);
  await within(panel).findByText(/Test · Sent/u, { selector: "li:nth-child(2)" });
  expect(outcome.textContent).toBe("Test requested · waiting for it to reach the Captain");

  state.runs = [
    makeRun({
      id: 2,
      status: "skipped",
      reason: "previous run still queued",
      automationRunId: "arun_1",
    }),
    ...(state.runs ?? []),
  ];
  await slot.behavior.experimental_invalidateRpc([routinesTag(captainId)]);
  await waitFor(() =>
    expect(within(panel).getByTestId("captain-routine-test").textContent).toBe(
      "Test skipped: previous run still queued",
    ),
  );
});

test("a Test keeps its observed outcome after newer runs replace its history row", async () => {
  const { captainId, section, slot, state } = await renderRoutines({
    routines: [routine()],
    runs: [makeRun({ automationRunId: "arun_1" })],
  });
  const panel = await openRow(section);
  fireEvent.click(within(panel).getByRole("button", { name: "Test run · starts agent" }));
  await within(panel).findByText(/^Test sent/u);

  state.runs = skippedRuns(5, true);
  await slot.behavior.experimental_invalidateRpc([routinesTag(captainId)]);
  await within(panel).findByText(/Skipped: newer run 5/u);
  expect(within(panel).getByTestId("captain-routine-test").textContent).toMatch(/^Test sent/u);
  const toggle = within(section).getByRole("button", { name: /^Routines/u });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  await within(section).findByText(/^Test sent/u);
});

test("reopening Routines finds the requested Test outside the visible history", async () => {
  const { captainId, calls, section, state } = await renderRoutines({ routines: [routine()] });
  await openRow(section);
  fireEvent.click(await within(section).findByRole("button", { name: "Test run · starts agent" }));
  await within(section).findByText(/^Test requested/u);
  const toggle = within(section).getByRole("button", { name: /^Routines/u });
  fireEvent.click(toggle);
  expect(within(section).queryByTestId("captain-routine-test")).toBeNull();

  state.runs = skippedRuns(5);
  state.testRuns = [makeRun({ automationRunId: "arun_1" }), ...state.runs];
  fireEvent.click(toggle);
  await within(section).findByText(/^Test sent/u);
  expect(calls).toContainEqual({
    method: "routineRuns",
    input: { captainId, routineId: "r1", runId: "arun_1" },
  });
});

test("Delete asks first, then removes the routine", async () => {
  const { section, calls } = await renderRoutines({ routines: [routine()] });
  await openRow(section);
  fireEvent.click(await within(section).findByRole("button", { name: "Delete" }));
  expect(calls.some((call) => call.method === "routineAction")).toBe(false);
  fireEvent.click(within(section).getByRole("button", { name: "Delete routine" }));
  await within(section).findByText(/Ask the Captain to set a routine/u);
  expect(calls).toContainEqual({
    method: "routineAction",
    input: expect.objectContaining({ routineId: "r1", action: "delete" }),
  });
});

test("the empty state's New routine opens the form; it creates with the browser's zone", async () => {
  const { captainId, section, calls } = await renderRoutines({ routines: [] });
  const form = await openNewRoutine(section);
  expect(document.activeElement).toBe(within(form).getByLabelText("Name"));
  expect(within(form).getByTestId("captain-routine-words").textContent).toMatch(
    /^When to run · Every weekday at 9:00 AM \(/u,
  );
  const create = within(form).getByRole("button", { name: "Create routine" }) as HTMLButtonElement;
  expect(create.disabled).toBe(true);
  fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Sweep" } });
  fireEvent.change(within(form).getByLabelText("Instruction"), {
    target: { value: "Nudge stalled crew." },
  });
  fireEvent.click(create);
  await waitFor(() =>
    expect(calls).toContainEqual({
      method: "saveRoutine",
      input: {
        captainId,
        routine: {
          name: "Sweep",
          instruction: "Nudge stalled crew.",
          schedule: {
            cron: "0 9 * * 1-5",
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
        },
      },
    }),
  );
  await waitFor(() => expect(within(section).queryByRole("form")).toBeNull());
});

test("Edit prefills the routine, shows a custom cron in words as typed, and saves by id", async () => {
  const custom = routine({
    schedule: { cron: "30 8 1 * *", timezone: "Asia/Tokyo" },
    when: "Monthly on the 1st at 8:30 AM",
  });
  const { captainId, section, calls } = await renderRoutines({ routines: [custom] });
  const form = await openEditRoutine(section);
  expect(fieldValue(form, "Time zone")).toBe("Asia/Tokyo");
  const cron = within(form).getByLabelText("Cron") as HTMLInputElement;
  expect(cron.value).toBe("30 8 1 * *");
  const words = within(form).getByTestId("captain-routine-words");
  expect(words.textContent).toBe("When to run · Monthly on the 1st at 8:30 AM (Asia/Tokyo)");
  fireEvent.change(cron, { target: { value: "*/5 * * * *" } });
  expect(words.textContent).toMatch(/runs 5 minutes apart/u);
  fireEvent.change(cron, { target: { value: "0 9 * * 1" } });
  expect(words.textContent).toBe("When to run · Every Monday at 9:00 AM (Asia/Tokyo)");
  fireEvent.click(within(form).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(calls).toContainEqual({
      method: "saveRoutine",
      input: expect.objectContaining({
        captainId,
        routineId: "r1",
        routine: expect.objectContaining({
          schedule: { cron: "0 9 * * 1", timezone: "Asia/Tokyo" },
        }),
      }),
    }),
  );
});

test("a refused save shows the server's reasons and keeps what was typed", async () => {
  const { section } = await renderRoutines({
    routines: [routine()],
    save: () =>
      refusedSave('routine r1 is already named "Stalled crew sweep"', "pick another --name"),
  });
  await within(section).findByText("Stalled crew sweep");
  const form = await submitNewRoutine(section, "Stalled crew sweep", "Again.");
  expect((await within(form).findByRole("alert")).textContent).toBe(
    'Not saved · routine r1 is already named "Stalled crew sweep"',
  );
  expect(fieldValue(form, "Name")).toBe("Stalled crew sweep");
});

test("collapsing Routines while saving keeps the restored draft locked", async () => {
  const pending = deferred<SaveRoutineResult>();
  const { section, calls } = await renderRoutines({
    routines: [routine()],
    save: () => pending.promise,
  });
  await submitNewRoutine(section, "New sweep", "Sweep");
  const toggle = within(section).getByRole("button", { name: /^Routines/u });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  const restored = await within(section).findByRole("form", { name: "New routine" });
  try {
    expect(within(restored).getByLabelText("Instruction").matches(":disabled")).toBe(true);
    expect(within(restored).getByRole("button", { name: "Saving…" }).matches(":disabled")).toBe(
      true,
    );
    expect(calls.filter((call) => call.method === "saveRoutine")).toHaveLength(1);
  } finally {
    pending.resolve({ ok: true, routine: saved({ id: "r9", name: "New sweep" }) });
  }
  await waitFor(() => expect(within(section).queryByRole("form")).toBeNull());
});

test("the form keeps its text, focus and caret when bb remounts the tab", async () => {
  const { captainId, section } = await renderRoutines({ routines: [] });
  const form = await openNewRoutine(section);
  const instruction = within(form).getByLabelText("Instruction") as HTMLTextAreaElement;
  instruction.focus();
  fireEvent.change(instruction, { target: { value: "Half typed" } });
  instruction.setSelectionRange(4, 4);
  fireEvent.select(instruction);
  cleanup();

  const again = await renderRoutines({ routines: [] }, captainId);
  const restored = (await within(again.section).findByLabelText(
    "Instruction",
  )) as HTMLTextAreaElement;
  expect(restored.value).toBe("Half typed");
  await waitFor(() => expect(document.activeElement).toBe(restored));
  expect(restored.selectionStart).toBe(4);
});

test("a closed row shows its last run, a failure in red", async () => {
  const { section } = await renderRoutines({
    routines: [
      routine({
        lastRun: makeRun({
          id: 3,
          trigger: "schedule",
          status: "skipped",
          reason: "previous run still queued",
          at: NOW - 60_000,
        }),
      }),
    ],
  });
  await within(section).findByText(/^Last run .* · Skipped: previous run still queued$/u);
});

test("a refused switch says why under the closed row", async () => {
  const { section } = await renderRoutines({
    routines: [routine()],
    refuse: "bb Automations did not take it: plugin automations is not running",
  });
  fireEvent.click(await within(section).findByRole("switch", { name: /Stalled crew sweep/u }));
  expect((await within(section).findByRole("alert")).textContent).toMatch(/did not take it/u);
  expect(within(section).queryByTestId("captain-routine-panel")).toBeNull();
  await waitFor(() =>
    expect(within(section).getByRole("switch").getAttribute("aria-checked")).toBe("true"),
  );
});

test("editing a one-shot's name sends its stored time back to the millisecond", async () => {
  // Off the whole minute, as `--in 90m` makes it.
  const at = NOW + 2 * 3_600_000 + 12_345;
  const { section, calls } = await renderRoutines({
    routines: [routine({ schedule: { at }, when: "Once" })],
  });
  const form = await openEditRoutine(section);
  fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Renamed" } });
  fireEvent.click(within(form).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(calls).toContainEqual({
      method: "saveRoutine",
      input: expect.objectContaining({
        routineId: "r1",
        routine: expect.objectContaining({ name: "Renamed", schedule: { at } }),
      }),
    }),
  );
});

test("a row whose live schedule is still loading shows its words, its switch waiting", async () => {
  const { section } = await renderRoutines({
    routines: [routine({ automation: null, scheduleLoading: true })],
  });
  await within(section).findByText("Every weekday at 9:00 AM · loading schedule…");
  expect((within(section).getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
});

test("a stale edit is refused with Reload, which starts again from the routine as it is", async () => {
  const { captainId, section, calls, state, slot } = await renderRoutines({
    routines: [routine()],
    save: () => refusedSave("this routine changed elsewhere", "reload", true),
  });
  const form = await openEditRoutine(section);
  fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Renamed" } });
  fireEvent.click(within(form).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(calls).toContainEqual({
      method: "saveRoutine",
      input: expect.objectContaining({ routineId: "r1", updatedAt: NOW }),
    }),
  );
  const alert = await within(form).findByRole("alert");
  expect(alert.textContent).toContain("changed elsewhere since you opened it");
  state.routines = [routine({ name: "Changed elsewhere", updatedAt: NOW + 5 })];
  await slot.behavior.experimental_invalidateRpc([routinesTag(captainId)]);
  await waitFor(() => expect(within(section).queryByText("Changed elsewhere")).not.toBeNull());
  fireEvent.click(within(alert).getByRole("button", { name: "Reload" }));
  const reloaded = await within(section).findByRole("form", { name: "Edit Changed elsewhere" });
  expect(fieldValue(reloaded, "Name")).toBe("Changed elsewhere");
  expect(within(reloaded).queryByRole("alert")).toBeNull();
});

test("a save that finishes after its draft was replaced leaves the new draft alone", async () => {
  const pending = deferred<SaveRoutineResult>();
  const { section } = await renderRoutines({ routines: [], save: () => pending.promise });
  let form = await submitNewRoutine(section, "Draft A", "A");
  fireEvent.click(within(form).getByRole("button", { name: "Cancel" }));
  fireEvent.click(within(section).getAllByRole("button", { name: "New routine" })[0]!);
  form = await within(section).findByRole("form", { name: "New routine" });
  fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Draft B" } });
  pending.resolve({ ok: true, routine: saved({ id: "r9", name: "Draft A" }) });
  await new Promise((settle) => setTimeout(settle, 50));
  expect(fieldValue(within(section).getByRole("form", { name: "New routine" }), "Name")).toBe(
    "Draft B",
  );
});

test("a refusal stays with its draft when bb remounts the tab", async () => {
  const refusing: RenderState = {
    routines: [],
    save: () => refusedSave("a Captain has at most 20 routines", "remove one"),
  };
  const first = await renderRoutines(refusing);
  const form = await submitNewRoutine(first.section, "One more", "x");
  await within(form).findByRole("alert");
  cleanup();
  const again = await renderRoutines(refusing, first.captainId);
  expect((await within(again.section).findByRole("alert")).textContent).toBe(
    "Not saved · a Captain has at most 20 routines",
  );
});

test("typing in the form re-renders no row", async () => {
  const many = Array.from({ length: 20 }, (_, index) =>
    routine({ id: `r${index + 1}`, name: `Routine ${index + 1}` }),
  );
  const { section } = await renderRoutines({ routines: many });
  await within(section).findByText("Routine 20");
  const form = await openNewRoutine(section);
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
  fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "S" } });
  await waitFor(() => expect(fieldValue(form, "Name")).toBe("S"));
  // Each row formats its next run; none ran for a keystroke.
  Object.defineProperty(proto, "format", original);
  expect(reads).toBe(0);
});

test("editing a field clears the last refusal", async () => {
  const { section } = await renderRoutines({
    routines: [],
    save: () => refusedSave('routine r1 is already named "Sweep"', "rename"),
  });
  const form = await submitNewRoutine(section, "Sweep", "x");
  await within(form).findByRole("alert");
  fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Sweep 2" } });
  await waitFor(() => expect(within(form).queryByRole("alert")).toBeNull());
});

test("the form's fields lock while its save is on its way", async () => {
  const pending = deferred<SaveRoutineResult>();
  const { section } = await renderRoutines({ routines: [], save: () => pending.promise });
  const form = await submitNewRoutine(section, "Sweep", "x");
  const instruction = within(form).getByLabelText("Instruction") as HTMLTextAreaElement;
  await waitFor(() => expect(instruction.closest("fieldset")?.disabled).toBe(true));
  pending.resolve(refusedSave("refused"));
  await waitFor(() => expect(instruction.closest("fieldset")?.disabled).toBe(false));
});

test("Escape cancels the form, and focus goes back to the Edit that opened it", async () => {
  const { section } = await renderRoutines({ routines: [routine()] });
  await openRow(section);
  const edit = await within(section).findByRole("button", { name: "Edit" });
  edit.focus();
  fireEvent.click(edit);
  const form = await within(section).findByRole("form", { name: "Edit Stalled crew sweep" });
  const name = within(form).getByLabelText("Name");
  expect(document.activeElement).toBe(name);
  fireEvent.keyDown(name, { key: "Escape" });
  await waitFor(() => expect(within(section).queryByRole("form")).toBeNull());
  await waitFor(() =>
    expect(document.activeElement).toBe(within(section).getByRole("button", { name: "Edit" })),
  );
});

test("Cancel on a new routine returns focus to New routine, not the page", async () => {
  const { section } = await renderRoutines({ routines: [] });
  const open = await within(section).findByRole("button", { name: "New routine" });
  open.focus();
  fireEvent.click(open);
  const form = await within(section).findByRole("form", { name: "New routine" });
  const cancel = within(form).getByRole("button", { name: "Cancel" });
  cancel.focus();
  fireEvent.click(cancel);
  await waitFor(() => expect(within(section).queryByRole("form")).toBeNull());
  await waitFor(() =>
    expect(
      document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent,
    ).toMatch(/New routine/u),
  );
});

test("a preset fills the New routine form and saves nothing until Save", async () => {
  const { section, calls } = await renderRoutines({ routines: [] });
  const presets = await within(section).findByTestId("captain-routine-presets");
  fireEvent.click(within(presets).getByRole("button", { name: /Unreviewed work digest/u }));
  const form = await within(section).findByRole("form", { name: "New routine" });
  expect(fieldValue(form, "Name")).toBe("Unreviewed work digest");
  expect(fieldValue(form, "Instruction")).toBe("List finished work waiting on review.");
  // Not one of the form's named schedules, so it opens as a custom cron to review.
  expect(fieldValue(form, "Cron")).toBe("0 16 * * 1-5");
  expect(calls.filter((call) => call.method === "saveRoutine")).toEqual([]);
  // A filled form takes the presets away.
  expect(within(section).queryByTestId("captain-routine-presets")).toBeNull();
});

test("a blank New routine form offers the presets, less any routine already named so", async () => {
  const { section } = await renderRoutines({
    routines: [routine({ name: "Monday week plan" })],
  });
  await within(section).findByText("Monday week plan");
  fireEvent.click(within(section).getAllByRole("button", { name: "New routine" })[0]!);
  const presets = await within(section).findByTestId("captain-routine-presets");
  expect(
    within(presets)
      .getAllByRole("button")
      .map((button) => button.dataset["routinePreset"]),
  ).toEqual(["unreviewed-work-digest"]);
});
