// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { crewTag, type CrewRosterMember } from "../contract/rpc.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, ui: U } = A;
const { banner } = await A.loadCaptainSlots();
afterEach(cleanup);

const CREW = "thr_crew";
const strip = (root: ParentNode = document) =>
  root.querySelector<HTMLElement>('[data-testid="captain-stopped"]');

/** A crew thread's message box, whose state and Continue a test controls. */
function render(over: { crewOf?: string | null; reply?: () => unknown } = {}) {
  const state = { crew: "stopped" as CrewRosterMember["state"] };
  const view = A.renderCaptainBanner(banner, {
    threadId: CREW,
    rpc: {
      crewOf: () => ({ [CREW]: over.crewOf === undefined ? CAPTAIN : over.crewOf }),
      crewRoster: () => ({
        captain: { threadId: CAPTAIN, name: "Kitchen", icon: { kind: "default" } },
        members: [
          {
            threadId: CREW,
            title: "Scale servings",
            role: "Implement",
            task: "ACORN-6",
            taskTitle: null,
            state: state.crew,
            updatedAt: 1,
          },
        ],
      }),
      continueCrew: over.reply ?? (() => ({ state: "continued" })),
    },
  });
  const moved = async (to: CrewRosterMember["state"]) => {
    state.crew = to;
    await act(async () => view.slot.behavior.experimental_invalidateRpc([crewTag(CAPTAIN)]));
  };
  return { ...view, moved };
}

test("a stopped thread says who leaves it alone, and Continue sends once and goes when it runs", async () => {
  const reply = A.deferred<{ state: string }>();
  const { slot, inputsOf, moved } = render({ reply: () => reply.promise });
  const el = await waitFor(() => strip(slot.container) ?? expect.fail("no strip"));
  U.hasText(el, "Stopped", "Kitchen will leave it until you continue");
  const button = U.btn(el, "Continue");
  fireEvent.click(button);
  fireEvent.click(button);
  await U.rpcInputs(inputsOf, "continueCrew", [{ threadId: CREW }]);
  U.hasText(el, "Continuing…");
  // Stopped again before it is seen to run, it can be pressed again.
  await act(async () => reply.resolve({ state: "continued" }));
  await waitFor(() => U.btn(el, "Continue"));
  await moved("working");
  await waitFor(() => expect(strip(slot.container)).toBeNull());
  // Stopped again: a new strip, ready to press.
  await moved("stopped");
  await waitFor(() => U.btn(strip(slot.container)!, "Continue"));
});

test("a Continue that fails says why, and keeps the strip and its button", async () => {
  let failing = true;
  const { slot, inputsOf } = render({
    reply: () => {
      if (failing) throw new Error("the machine is offline");
      return { state: "continued" };
    },
  });
  const el = await waitFor(() => strip(slot.container) ?? expect.fail("no strip"));
  fireEvent.click(U.btn(el, "Continue"));
  await slot.findByText("Couldn’t continue: the machine is offline");
  failing = false;
  fireEvent.click(U.btn(el, "Continue"));
  await waitFor(() => expect(inputsOf("continueCrew")).toHaveLength(2));
  expect(slot.queryByText(/Couldn’t continue/u)).toBeNull();
});

test("crew that is idle, working or no Captain's shows no strip", async () => {
  const { slot, of, moved } = render();
  await waitFor(() => expect(strip(slot.container)).not.toBeNull());
  for (const state of ["idle", "working", "errored", "needs-input"] as const) {
    await moved(state);
    await waitFor(() => expect(strip(slot.container)).toBeNull());
  }
  cleanup();
  const other = render({ crewOf: null });
  await waitFor(() => expect(other.of("crewOf")).toHaveLength(1));
  await U.settle();
  expect([strip(other.slot.container), other.of("crewRoster").length]).toEqual([null, 0]);
  expect(of("continueCrew")).toEqual([]);
});
