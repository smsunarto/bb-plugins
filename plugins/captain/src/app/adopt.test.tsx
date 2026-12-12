// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { captainContract, type AdoptOptions, type AdoptResult } from "../contract/rpc.ts";
import { adoptItem, adoptedDetail, openAdopt, type AdoptData } from "./adopt.tsx";
import { CAPTAIN, loadCaptainSlots } from "../../test/app-fixtures.ts";

Element.prototype.scrollIntoView ??= () => {};
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= () => {};

const { adoptOverlay: overlay, adoptAction: registration } = await loadCaptainSlots();
afterEach(cleanup);

const target = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "thr_side",
    projectId: "proj_plugins",
    parentThreadId: null,
    archivedAt: null,
    ...overrides,
  }) as never;
const data = (crewOf: Record<string, string | null> = {}): AdoptData => ({
  captains: new Set([CAPTAIN]),
  crewOf,
});
const item = (thread: never, value: AdoptData | null) =>
  registration.item({ thread, data: value } as never);

const captain = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name,
  repos: [{ key: "BBP", name: "bb-plugins", bbProjectId: "proj_plugins" }],
  tasks: [
    { key: "BBP-1", title: "Render PR images", status: "todo", held: [] },
    { key: "BBP-4", title: "Taken task", status: "todo", held: ["implement" as const] },
  ],
  blockers: [],
  ...overrides,
});

const base: AdoptOptions = {
  thread: { id: "thr_side", title: "Fix the sidebar flicker", projectId: "proj_plugins" },
  captains: [captain(CAPTAIN, "Plugins")],
  roles: [
    { value: "implement", label: "Implement" },
    { value: "review", label: "Review" },
  ],
  tasksError: null,
  current: null,
};
const adopted: AdoptResult = {
  ok: true,
  task: "BBP-2",
  created: true,
  detail: "contract on first tell",
  warnings: [],
};

type State = { options: AdoptOptions; adopt?: (input: unknown) => unknown };

function render(state: State = { options: base }) {
  const calls: { method: string; input: unknown }[] = [];
  const slot = renderSlot(overlay, {} as never, {
    experimental_rpcContract: captainContract,
    rpc: {
      adoptOptions: (input: unknown) => (
        calls.push({ method: "adoptOptions", input }),
        state.options
      ),
      adopt: (input: unknown) => {
        calls.push({ method: "adopt", input });
        return state.adopt === undefined ? adopted : state.adopt(input);
      },
    } as never,
  });
  return { slot, calls, adoptInput: () => calls.find((call) => call.method === "adopt")?.input };
}

type Slot = ReturnType<typeof render>["slot"];

async function open(slot: Slot, threadId = "thr_side") {
  act(() => openAdopt(threadId));
  await slot.findByRole("button", { name: "Adopt" });
}

async function renderOpen(state: State = { options: base }) {
  const ctx = render(state);
  await open(ctx.slot);
  return ctx;
}

function openPicker(slot: Slot, label: string) {
  const trigger = slot.getByLabelText(label);
  fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" });
  fireEvent.keyDown(trigger, { key: "Enter" });
}

async function choose(slot: Slot, label: string, option: string | RegExp) {
  openPicker(slot, label);
  fireEvent.click(await slot.findByRole("option", { name: option }));
  await waitFor(() => expect(slot.queryByRole("listbox")).toBeNull());
}

const clickAdopt = (slot: Slot) => fireEvent.click(slot.getByRole("button", { name: "Adopt" }));
const close = (slot: Slot) =>
  act(() => fireEvent.click(slot.getByRole("button", { name: /Cancel|Done/u })));
const titleValue = (slot: Slot) => (slot.getByLabelText("Title") as HTMLInputElement).value;

test("hidden with no live Captain and on a Captain; disabled on crew on a task and archived", () => {
  expect(item(target(), null)).toBeNull();
  expect(item(target(), { captains: new Set(), crewOf: {} })).toBeNull();
  expect(item(target({ id: CAPTAIN }), data())).toBeNull();
  expect(item(target({ parentThreadId: CAPTAIN }), data({ thr_side: CAPTAIN }))).toMatchObject({
    disabled: true,
    detail: "Already a Captain's crew",
  });
  expect(item(target({ archivedAt: 1 }), data())).toMatchObject({ disabled: true });
  expect(
    item(target({ parentThreadId: CAPTAIN }), data({ thr_side: null }))?.disabled,
  ).toBeUndefined();
  expect(item(target({ parentThreadId: "thr_other" }), data())?.disabled).toBeUndefined();
});

test("the overlay reads nothing until the action opens it", async () => {
  const { slot, calls } = render();
  await new Promise((settle) => setTimeout(settle, 20));
  expect(calls).toEqual([]);
  expect(slot.queryByRole("dialog")).toBeNull();
});

test("defaults to a new task from the title as Implement; focus moves to the form, then Done", async () => {
  const { slot, adoptInput } = await renderOpen();
  expect(titleValue(slot)).toBe("Fix the sidebar flicker");
  expect(slot.queryByLabelText("Captain")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(slot.getByLabelText("Task")));
  clickAdopt(slot);
  await slot.findByText(/Adopted into Plugins as Implement on BBP-2 \(new task\)/u);
  expect(adoptInput()).toEqual({
    captainId: CAPTAIN,
    threadId: "thr_side",
    role: "implement",
    task: { kind: "new", projectKey: "BBP", title: "Fix the sidebar flicker" },
  });
  await waitFor(() =>
    expect(document.activeElement).toBe(slot.getByRole("button", { name: "Done" })),
  );
  close(slot);
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
});

test("picks an existing task and another role", async () => {
  const { slot, adoptInput } = await renderOpen({
    options: base,
    adopt: () => ({ ...adopted, task: "BBP-1", created: false }),
  });
  await choose(slot, "Task", /BBP-1 · Render PR images/u);
  expect(slot.queryByLabelText("Title")).toBeNull();
  await choose(slot, "Role", "Review");
  clickAdopt(slot);
  await slot.findByText(/Adopted into Plugins as Review on BBP-1\./u);
  expect(adoptInput()).toMatchObject({ role: "review", task: { kind: "existing", key: "BBP-1" } });
  close(slot);
});

test("a task with a live thread in the role is disabled, with the reason", async () => {
  const { slot } = await renderOpen();
  openPicker(slot, "Task");
  const taken = await slot.findByRole("option", { name: /BBP-4 · Taken task/u });
  expect(taken.getAttribute("aria-disabled")).toBe("true");
  expect(taken.textContent).toContain("Has a live Implement thread");
  fireEvent.keyDown(taken, { key: "Escape" });
  close(slot);
});

test("with two Captains, the picker chooses which one", async () => {
  const { slot, adoptInput } = await renderOpen({
    options: { ...base, captains: [captain(CAPTAIN, "Plugins"), captain("thr_b", "Rampage")] },
  });
  await waitFor(() => expect(document.activeElement).toBe(slot.getByLabelText("Captain")));
  await choose(slot, "Captain", "Rampage");
  clickAdopt(slot);
  await slot.findByText(/Adopted into Rampage as Implement/u);
  expect(adoptInput()).toMatchObject({ captainId: "thr_b" });
  close(slot);
});

test("success names what was submitted, and fields are locked while the adopt runs", async () => {
  let finish: (value: AdoptResult) => void = () => {};
  const { slot } = await renderOpen({
    options: base,
    adopt: () => new Promise<AdoptResult>((resolve) => (finish = resolve)),
  });
  clickAdopt(slot);
  await slot.findByRole("button", { name: "Adopting…" });
  expect(slot.getByLabelText("Role").matches(":disabled")).toBe(true);
  expect(slot.getByLabelText("Title").matches(":disabled")).toBe(true);
  await act(async () => finish(adopted));
  await slot.findByText(/as Implement on BBP-2/u);
  close(slot);
});

test("a refusal shows its blockers; a call failure shows its message", async () => {
  const state: State = {
    options: base,
    adopt: () => ({
      ok: false,
      blockers: [
        {
          reason: "BBP-1 already has a live Implement thread, thr_x",
          fix: "pick another task or role",
        },
      ],
    }),
  };
  const { slot } = await renderOpen(state);
  clickAdopt(slot);
  const alert = await slot.findByRole("alert");
  expect(alert.textContent).toContain("already has a live Implement thread");
  expect(alert.textContent).toContain("pick another task or role");
  expect(alert.textContent).not.toContain("--again");

  state.adopt = () => {
    throw new Error("bb did not answer");
  };
  clickAdopt(slot);
  await waitFor(() => expect(slot.getByRole("alert").textContent).toContain("bb did not answer"));
  close(slot);
});

test("a Captain that cannot take the thread shows why, and Adopt stays off", async () => {
  const { slot, calls } = await renderOpen({
    options: {
      ...base,
      captains: [
        captain(CAPTAIN, "Plugins", {
          blockers: [{ reason: "thr_side is a fork", fix: "start a new crew thread" }],
        }),
      ],
    },
  });
  await slot.findByText("thr_side is a fork");
  expect((slot.getByRole("button", { name: "Adopt" }) as HTMLButtonElement).disabled).toBe(true);
  expect(calls.some((call) => call.method === "adopt")).toBe(false);
  close(slot);
});

test("a title over the limit is clamped, so Adopt sends a valid one", async () => {
  const { slot, adoptInput } = await renderOpen({
    options: { ...base, thread: { ...base.thread, title: "x".repeat(260) } },
  });
  expect(titleValue(slot)).toHaveLength(200);
  clickAdopt(slot);
  await slot.findByText(/Adopted into/u);
  expect(adoptInput()).toMatchObject({ task: { title: "x".repeat(200) } });
  close(slot);
});

test("each open reads fresh options: a renamed thread's new title reaches the field", async () => {
  const state: State = { options: base };
  const { slot, calls } = await renderOpen(state);
  close(slot);
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());

  state.options = { ...base, thread: { ...base.thread, title: "Stop the flicker on resize" } };
  await open(slot);
  expect(titleValue(slot)).toBe("Stop the flicker on resize");
  expect(calls.filter((call) => call.method === "adoptOptions")).toHaveLength(2);
  close(slot);
});

test("a picked Captain archived while open falls back to a live one", async () => {
  const state: State = {
    options: { ...base, captains: [captain(CAPTAIN, "Plugins"), captain("thr_b", "Rampage")] },
  };
  const { slot } = await renderOpen(state);
  state.options = { ...base, captains: [captain("thr_b", "Rampage")] };
  await slot.experimental_invalidateRpc(["captains"]);
  await waitFor(() => expect(slot.queryByLabelText("Captain")).toBeNull());
  expect(slot.queryByText(/No live Captain/u)).toBeNull();
  expect(slot.getByRole("button", { name: "Adopt" })).toBeTruthy();
  close(slot);
});

test("the dialog names its one Captain without CLI words; success says what's next and links on", async () => {
  const { slot } = await renderOpen();
  const dialog = slot.getByRole("dialog");
  expect(dialog.textContent).toContain("The thread moves under Plugins as crew on a task.");
  expect(dialog.textContent).not.toContain("bb captain");
  clickAdopt(slot);
  await slot.findByText("It gets its brief with the Captain's next message.");
  expect(dialog.textContent).not.toContain("contract");
  expect(slot.getByRole("link", { name: "Open BBP-2" }).getAttribute("href")).toBe(
    "/plugins/scott-tasks/tasks/task/BBP-2",
  );
  expect(slot.getByRole("button", { name: "Open Captain" })).not.toBeNull();
  close(slot);
});

test("the CLI's adopt detail reads as what happens next", () => {
  expect(adoptedDetail("contract sent")).toEqual(["The thread has its brief."]);
  expect(
    adoptedDetail("contract on first tell; contract not sent: offline; permission is auto"),
  ).toEqual([
    "It gets its brief with the Captain's next message.",
    "Its brief was not sent: offline",
    "permission is auto",
  ]);
});

test("crew of another Captain: the dialog says so and its button moves the thread", async () => {
  const { slot, adoptInput } = render({
    options: {
      ...base,
      captains: [
        captain(CAPTAIN, "Plugins", {
          blockers: [
            { reason: "thr_side is already crew of the Plugins Captain", fix: "nothing to do" },
          ],
        }),
        captain("thr_b", "Rampage"),
      ],
      current: { id: CAPTAIN, name: "Plugins" },
    },
  });
  act(() => openAdopt("thr_side"));
  const move = await slot.findByRole("button", { name: "Move to Rampage" });
  expect(slot.getByTestId("captain-adopt-move").textContent).toBe(
    "Plugins has this thread now. Adopting moves it to Rampage.",
  );
  fireEvent.click(move);
  await slot.findByText(/Moved to Rampage as Implement on BBP-2/u);
  expect(adoptInput()).toMatchObject({ captainId: "thr_b", moveFrom: CAPTAIN });
  close(slot);
});

test("the optional goal goes with the adopt, trimmed, and is left out when empty", async () => {
  const { slot, adoptInput } = await renderOpen();
  fireEvent.change(slot.getByLabelText("What should the Captain do with this?"), {
    target: { value: "  Finish the fix and open a PR  " },
  });
  clickAdopt(slot);
  await slot.findByText(/Adopted into Plugins/u);
  expect(adoptInput()).toMatchObject({ goal: "Finish the fix and open a PR" });
  expect(adoptInput()).not.toHaveProperty("moveFrom");
  close(slot);
});

test("the menu item moves crew when another Captain is live, and stays disabled with one", () => {
  const thread = { id: "thr_side", parentThreadId: CAPTAIN, archivedAt: null } as never;
  const crewOf = { thr_side: CAPTAIN };
  expect(adoptItem({ thread, data: { captains: new Set([CAPTAIN]), crewOf } })).toMatchObject({
    disabled: true,
  });
  expect(
    adoptItem({ thread, data: { captains: new Set([CAPTAIN, "thr_b"]), crewOf } }),
  ).toMatchObject({ detail: "Move to another Captain" });
});
