// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vite-plus/test";
import type { AdoptOptions, AdoptResult } from "../contract/rpc.ts";
import { openAdopt, type AdoptData } from "./adopt.ts";
import { adoptedDetail } from "./adopt-dialog.tsx";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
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
  crewFailed: false,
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
  expect(
    item(target({ parentThreadId: CAPTAIN }), data({ thr_side: CAPTAIN }, [CAPTAIN, "thr_b"])),
  ).toMatchObject({ detail: "Move to another Captain" });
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
  taskUrl: A.issueUrl("BBP-2"),
};

type State = { options: AdoptOptions; adopt?: (input: unknown) => unknown };

function render(state: State = { options: base }) {
  const slot = A.renderCaptainSlot(
    overlay,
    {},
    {
      rpc: {
        adoptOptions: () => state.options,
        adopt: (input: unknown) => (state.adopt === undefined ? adopted : state.adopt(input)),
      },
    },
  );
  return {
    slot,
    calls: slot.inspection.rpcCalls,
    adoptInput: () => U.inputsOf(slot, "adopt")[0],
  };
}

type Slot = ReturnType<typeof render>["slot"];
const open = async (slot: Slot, threadId = "thr_side") => (
  act(() => openAdopt(threadId)),
  await U.findBtn(slot, "Adopt")
);
/** Open a picker by its label and choose the option with this name. */
async function choose(slot: Slot, label: string, option: string | RegExp) {
  U.openTrigger(U.field(slot, label));
  fireEvent.click(await slot.findByRole("option", { name: option }));
  await waitFor(() => expect(slot.queryByRole("listbox")).toBeNull());
}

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
  expect(U.byId(slot, "captain-adopt-move").textContent).toBe(
    "Plugins has this thread now. Adopting moves it to Rampage.",
  );
  fireEvent.click(move);
  await slot.findByText(/Moved to Rampage as Implement on BBP-2/u);
  expect(adoptInput()).toMatchObject({ captainId: "thr_b", moveFrom: CAPTAIN });
});

test("the optional goal goes with the adopt, trimmed, and is left out when empty", async () => {
  const { slot, adoptInput } = render();
  await open(slot);
  U.setField(slot, "What should the Captain do with this?", "  Finish the fix and open a PR  ");
  U.clickBtn(slot, "Adopt");
  await slot.findByText(/Adopted into Plugins/u);
  expect(adoptInput()).toMatchObject({ goal: "Finish the fix and open a PR" });
  expect(adoptInput()).not.toHaveProperty("moveFrom");
});
