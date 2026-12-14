// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { captainContract, type AdoptOptions, type AdoptResult } from "../contract/rpc.ts";
import { adoptItem, adoptedDetail, openAdopt, type AdoptData } from "./adopt.tsx";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
Element.prototype.scrollIntoView ??= () => {};
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.releasePointerCapture ??= () => {};

const { adoptOverlay: overlay, adoptAction: registration } = await A.loadCaptainSlots();

afterEach(() => {
  if (document.body.querySelector("[role=dialog]")) {
    const dismiss = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      /^(Cancel|Done)$/u.test(b.textContent ?? ""),
    );
    if (dismiss) act(() => fireEvent.click(dismiss));
  }
  cleanup();
});

const target = (o: Record<string, unknown> = {}) =>
  ({
    id: "thr_side",
    projectId: "proj_plugins",
    parentThreadId: null,
    archivedAt: null,
    ...o,
  }) as never;
const data = (crewOf: Record<string, string | null> = {}, captains = [CAPTAIN]): AdoptData => ({
  captains: new Set(captains),
  crewOf,
});
const item = (thread: never, value: AdoptData | null) =>
  registration.item({ thread, data: value } as never);

test("hidden with no live Captain and on a Captain; disabled on crew on a task and archived", () => {
  for (const [thread, val] of [
    [target(), null],
    [target(), data({}, [])],
    [target({ id: CAPTAIN }), data()],
  ] as const) {
    expect(item(thread, val)).toBeNull();
  }
  expect(item(target({ parentThreadId: CAPTAIN }), data({ thr_side: CAPTAIN }))).toMatchObject({
    disabled: true,
    detail: "Already a Captain's crew",
  });
  expect(item(target({ archivedAt: 1 }), data())).toMatchObject({ disabled: true });
  // A Captain's child on no task, such as a half-finished adopt, can be adopted.
  expect(
    item(target({ parentThreadId: CAPTAIN }), data({ thr_side: null }))?.disabled,
  ).toBeUndefined();
  expect(item(target({ parentThreadId: "thr_other" }), data())?.disabled).toBeUndefined();
});

const captain = (id: string, name: string, o: Record<string, unknown> = {}) => ({
  id,
  name,
  repos: [{ key: "BBP", name: "bb-plugins", bbProjectId: "proj_plugins" }],
  tasks: [
    { key: "BBP-1", title: "Render PR images", status: "todo", held: [] },
    { key: "BBP-4", title: "Taken task", status: "todo", held: ["implement" as const] },
  ],
  blockers: [],
  ...o,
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
  const slot = renderSlot(overlay, {} as never, {
    experimental_rpcContract: captainContract,
    rpc: {
      adoptOptions: () => state.options,
      adopt: (input: unknown) => (state.adopt === undefined ? adopted : state.adopt(input)),
    } as never,
  });
  const calls = slot.inspection.rpcCalls;
  return { slot, calls, adoptInput: () => calls.find((c) => c.method === "adopt")?.input };
}

type Slot = ReturnType<typeof render>["slot"];
const open = async (slot: Slot, threadId = "thr_side") => (
  act(() => openAdopt(threadId)),
  await U.findBtn(slot, "Adopt")
);
/** Open a picker by its label and choose the option with this name. */
async function choose(slot: Slot, label: string, option: string | RegExp) {
  U.openTrigger(slot.getByLabelText(label));
  fireEvent.click(await slot.findByRole("option", { name: option }));
  await waitFor(() => expect(slot.queryByRole("listbox")).toBeNull());
}
const titleValue = (slot: Slot) => (slot.getByLabelText("Title") as HTMLInputElement).value;
const close = (slot: Slot) => act(() => U.clickBtn(slot, /Cancel|Done/u));

test("the overlay reads nothing until the action opens it", async () => {
  const { slot, calls } = render();
  await U.settle(20);
  expect(calls).toEqual([]);
  expect(slot.queryByRole("dialog")).toBeNull();
});

test("defaults to a new task from the title as Implement; names Captain without CLI words; focus moves to form then Done", async () => {
  const { slot, adoptInput } = render();
  await open(slot);
  const dialog = slot.getByRole("dialog");
  U.hasText(dialog, "The thread moves under Plugins as crew on a task.");
  U.noText(dialog, "bb captain");
  expect(titleValue(slot)).toBe("Fix the sidebar flicker");
  // One Captain: no Captain picker; focus is on the first field, not Close.
  expect(slot.queryByLabelText("Captain")).toBeNull();
  await U.waitFocused(slot.getByLabelText("Task"));
  U.clickBtn(slot, "Adopt");
  await slot.findByText(/Adopted into Plugins as Implement on BBP-2 \(new task\)/u);
  expect(slot.getByText("It gets its brief with the Captain's next message.")).toBeTruthy();
  U.noText(dialog, "contract");
  expect(U.attr(slot.getByRole("link", { name: "Open BBP-2" }), "href")).toBe(
    "/plugins/scott-tasks/tasks/task/BBP-2",
  );
  expect(U.btn(slot, "Open Captain")).not.toBeNull();
  expect(adoptInput()).toEqual({
    captainId: CAPTAIN,
    threadId: "thr_side",
    role: "implement",
    task: { kind: "new", projectKey: "BBP", title: "Fix the sidebar flicker" },
  });
  await U.waitFocused(U.btn(slot, "Done"));
  close(slot);
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
});

test("picks an existing task and another role, and disables a task with a live thread in that role", async () => {
  const { slot, adoptInput } = render({
    options: base,
    adopt: () => ({ ...adopted, task: "BBP-1", created: false }),
  });
  await open(slot);
  U.openTrigger(slot.getByLabelText("Task"));
  const taken = await slot.findByRole("option", { name: /BBP-4 · Taken task/u });
  expect(taken.getAttribute("aria-disabled")).toBe("true");
  U.hasText(taken, "Has a live Implement thread");
  fireEvent.click(await slot.findByRole("option", { name: /BBP-1 · Render PR images/u }));
  await waitFor(() => expect(slot.queryByRole("listbox")).toBeNull());
  expect(slot.queryByLabelText("Title")).toBeNull();
  await choose(slot, "Role", "Review");
  U.clickBtn(slot, "Adopt");
  await slot.findByText(/Adopted into Plugins as Review on BBP-1\./u);
  expect(adoptInput()).toMatchObject({ role: "review", task: { kind: "existing", key: "BBP-1" } });
});

test("with two Captains, picker chooses one and falls back if a picked Captain is archived", async () => {
  const two = [captain(CAPTAIN, "Plugins"), captain("thr_b", "Rampage")];
  const { slot, adoptInput } = render({ options: { ...base, captains: two } });
  await open(slot);
  await U.waitFocused(slot.getByLabelText("Captain"));
  await choose(slot, "Captain", "Rampage");
  U.clickBtn(slot, "Adopt");
  await slot.findByText(/Adopted into Rampage as Implement/u);
  expect(adoptInput()).toMatchObject({ captainId: "thr_b" });
  close(slot);
  cleanup();

  const state: State = { options: { ...base, captains: two } };
  const live = render(state).slot;
  await open(live);
  state.options = { ...base, captains: [two[1]!] };
  await live.experimental_invalidateRpc(["captains"]);
  await waitFor(() => expect(live.queryByLabelText("Captain")).toBeNull());
  expect(live.queryByText(/No live Captain/u)).toBeNull();
  expect(U.btn(live, "Adopt")).toBeTruthy();
});

test("success names what was submitted, and fields are locked while the adopt runs", async () => {
  const pending = A.deferred<AdoptResult>();
  const { slot } = render({ options: base, adopt: () => pending.promise });
  await open(slot);
  U.clickBtn(slot, "Adopt");
  await U.findBtn(slot, "Adopting…");
  expect(slot.getByLabelText("Role").matches(":disabled")).toBe(true);
  expect(slot.getByLabelText("Title").matches(":disabled")).toBe(true);
  await act(async () => pending.resolve(adopted));
  await slot.findByText(/as Implement on BBP-2/u);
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
  const { slot } = render(state);
  await open(slot);
  U.clickBtn(slot, "Adopt");
  const alert = await slot.findByRole("alert");
  U.hasText(alert, "already has a live Implement thread", "pick another task or role");
  U.noText(alert, "--again");

  state.adopt = () => {
    throw new Error("bb did not answer");
  };
  U.clickBtn(slot, "Adopt");
  await waitFor(() => U.hasText(slot.getByRole("alert"), "bb did not answer"));
});

test("a Captain that cannot take the thread shows why, and Adopt stays off", async () => {
  const { slot, calls } = render({
    options: {
      ...base,
      captains: [
        captain(CAPTAIN, "Plugins", {
          blockers: [{ reason: "thr_side is a fork", fix: "start a new crew thread" }],
        }),
      ],
    },
  });
  await open(slot);
  await slot.findByText("thr_side is a fork");
  expect(U.btn(slot, "Adopt").disabled).toBe(true);
  expect(calls.some((c) => c.method === "adopt")).toBe(false);
});

// Review findings 7 and 9 on 8f210e0, from its repro tests.
test("a title over the limit is clamped, so Adopt sends a valid one", async () => {
  const { slot, adoptInput } = render({
    options: { ...base, thread: { ...base.thread, title: "x".repeat(260) } },
  });
  await open(slot);
  expect(titleValue(slot)).toHaveLength(200);
  U.clickBtn(slot, "Adopt");
  await slot.findByText(/Adopted into/u);
  expect(adoptInput()).toMatchObject({ task: { title: "x".repeat(200) } });
});

test("each open reads fresh options: a renamed thread's new title reaches the field", async () => {
  const state: State = { options: base };
  const { slot, calls } = render(state);
  await open(slot);
  close(slot);
  await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());

  state.options = { ...base, thread: { ...base.thread, title: "Stop the flicker on resize" } };
  await open(slot);
  expect(titleValue(slot)).toBe("Stop the flicker on resize");
  expect(calls.filter((c) => c.method === "adoptOptions")).toHaveLength(2);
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
  const options: AdoptOptions = {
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
  };
  const { slot, adoptInput } = render({ options });
  act(() => openAdopt("thr_side"));
  // It starts on the other Captain, never the one it is crew of.
  const move = await U.findBtn(slot, "Move to Rampage");
  expect(slot.getByTestId("captain-adopt-move").textContent).toBe(
    "Plugins has this thread now. Adopting moves it to Rampage.",
  );
  fireEvent.click(move);
  await slot.findByText(/Moved to Rampage as Implement on BBP-2/u);
  expect(adoptInput()).toMatchObject({ captainId: "thr_b", moveFrom: CAPTAIN });
});

test("the optional goal goes with the adopt, trimmed, and is left out when empty", async () => {
  const { slot, adoptInput } = render();
  await open(slot);
  U.change(
    slot.getByLabelText("What should the Captain do with this?"),
    "  Finish the fix and open a PR  ",
  );
  U.clickBtn(slot, "Adopt");
  await slot.findByText(/Adopted into Plugins/u);
  expect(adoptInput()).toMatchObject({ goal: "Finish the fix and open a PR" });
  expect(adoptInput()).not.toHaveProperty("moveFrom");
});

test("the menu item moves crew when another Captain is live, and stays disabled with one", () => {
  const thread = target({ parentThreadId: CAPTAIN });
  const crewOf = { thr_side: CAPTAIN };
  expect(adoptItem({ thread, data: data(crewOf, [CAPTAIN]) })).toMatchObject({ disabled: true });
  expect(adoptItem({ thread, data: data(crewOf, [CAPTAIN, "thr_b"]) })).toMatchObject({
    detail: "Move to another Captain",
  });
});
