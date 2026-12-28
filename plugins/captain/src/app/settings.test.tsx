// @vitest-environment jsdom
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { Rung } from "../contract/ladder.ts";
import * as A from "../../test/app-fixtures.ts";
import { LINEAR_OUTAGES } from "../../test/linear-outages.ts";

const U = A.ui;
const { crewModels: section } = await A.loadCaptainSlots();

afterEach(cleanup);

const ANTIGRAVITY: Rung = {
  providerId: "acp-antigravity",
  model: "gemini-4-neon",
  reasoningLevel: "high",
};

function render(
  implement: Rung[],
  delay?: Promise<void>,
  problem: { reason: string; fix: string } | null = null,
) {
  const saved: { role: string; rungs: Rung[] | null }[] = [];
  let rungs = implement;
  const ladder = () => ({
    affectedCaptains: [{ threadId: "thr_one", name: "First" }],
    roles: [
      { role: "implement", label: "Implement", rungs, custom: true, defaults: implement },
      { role: "review", label: "Review", rungs: implement, custom: false, defaults: implement },
    ],
  });
  const slot = A.renderCaptainSlot(
    section,
    {},
    {
      rpc: {
        ladders: ladder,
        linearProblem: () => problem,
        setLadder: async (input: { role: string; rungs: Rung[] | null }) => {
          saved.push(input);
          await delay;
          rungs = input.rungs ?? implement;
          return ladder().roles[0];
        },
      },
    },
  );
  return { slot, saved };
}

test("a picker that re-emits an ACP rung with its `default` tier saves nothing", async () => {
  const { slot, saved } = render([ANTIGRAVITY]);
  const picker = U.byId(
    await slot.findByRole("region", { name: "Implement ladder" }),
    "bb-provider-model-picker",
  );

  // bb's picker normalizes a provider that declares tiers to `default`; Captain stores no tier.
  U.setField(picker, "Service tier", "default");
  U.clickBtn(picker, "Apply execution selection");
  expect(saved).toEqual([]);

  U.setField(picker, "Model", "gemini-4-carbon");
  U.clickBtn(picker, "Apply execution selection");
  expect(saved).toEqual([]);
  await slot.findByText(/First/u);
  U.clickBtn(slot, "Cancel");
  expect(saved).toEqual([]);
  U.setField(picker, "Model", "gemini-4-carbon");
  U.clickBtn(picker, "Apply execution selection");
  await slot.findByText(/First/u);
  U.clickBtn(slot, "Apply");
  await waitFor(() =>
    expect(saved).toEqual([
      { role: "implement", rungs: [{ ...ANTIGRAVITY, model: "gemini-4-carbon" }] },
    ]),
  );
});

test("a delayed Apply cannot discard the next edit", async () => {
  const delay = A.deferred();
  const { slot, saved } = render([ANTIGRAVITY], delay.promise);
  const picker = U.byId(
    await slot.findByRole("region", { name: "Implement ladder" }),
    "bb-provider-model-picker",
  );
  const edit = (model: string) => {
    U.setField(picker, "Model", model);
    U.clickBtn(picker, "Apply execution selection");
  };
  edit("model-one");
  U.clickBtn(slot, "Apply");
  await waitFor(() => expect(saved).toHaveLength(1));
  edit("model-two");
  delay.resolve();
  await waitFor(() => expect(U.btn(slot, "Apply").hasAttribute("disabled")).toBe(false));
  U.clickBtn(slot, "Apply");
  await waitFor(() =>
    expect(saved.map((s) => s.rungs?.[0]?.model)).toEqual(["model-one", "model-two"]),
  );
});

test("without Linear the section says what is missing and how to connect, and with it says nothing", async () => {
  const { slot } = render([ANTIGRAVITY], undefined, {
    reason: "Captain keeps tasks in Linear, and Linear grants bb no team",
    fix: "run bb linear install and allow at least one team",
  });
  const alert = await slot.findByRole("alert");
  U.hasText(
    alert,
    "Linear grants bb no team. To go on: run bb linear install and allow at least one team.",
  );
  await slot.findByRole("region", { name: "Implement ladder" });
  cleanup();

  const connected = render([ANTIGRAVITY]);
  await connected.slot.findByRole("region", { name: "Implement ladder" });
  expect(connected.slot.queryByRole("alert")).toBeNull();
});

test.each(Object.entries(LINEAR_OUTAGES))(
  "%s: the section shows the reason and the fix as given",
  async (_, problem) => {
    const { slot } = render([ANTIGRAVITY], undefined, problem);
    const alert = await slot.findByRole("alert");
    expect(alert.textContent).toBe(`${problem.reason}. To go on: ${problem.fix}.`);
  },
);
