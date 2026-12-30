// @vitest-environment jsdom
/** An item's buttons: what their tooltips say, which keys answer, and where focus goes after. */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { QueueItem } from "../contract/queue.ts";
import * as A from "../../test/app-fixtures.ts";

const { banner } = await A.loadCaptainSlots();
const { ActionButton, itemActions } = await import("./item-controls.tsx");
const { ui: U, makeAsk } = A;
afterEach(() => (A.cleanupBannerTest(), vi.restoreAllMocks()));

const plan = makeAsk({
  askKind: "plan",
  text: "Rollout",
  options: ["Approve", "Request changes", "Hold"],
});
const second = makeAsk({ id: "a2", askKind: "improve", text: "Second" });

/** The banner with `item` open: a lone one opens by itself, a change once its review is read. */
async function open(item: QueueItem) {
  const view = A.renderCaptainBanner(banner, {
    [item.kind === "ask" ? "asks" : item.kind === "note" ? "notes" : "crew"]: [item],
  });
  const card = await U.findId(view.slot, "captain-needs-you");
  // A change is a row until it is opened.
  if (item === passedShip) U.toggleRow(item.key);
  await waitFor(() => expect(U.openKey()).toBe(item.key));
  return { ...view, card };
}

function checkPlanTitles(root: HTMLElement) {
  const buttons = [...root.querySelectorAll("button")];
  expect(buttons.length).toBeGreaterThan(0);
  for (const button of buttons) expect(button.title).not.toMatch(/ \([1-9]\)$/u);
  expect(U.btn(root, "Approve").title).toContain("Approve");
  expect(U.btn(root, "Hold").title).toBe("Hold — the plan waits; nothing starts");
}

test("plan buttons name no number key", async () => {
  const { card } = await open(plan);
  expect(U.btn(card, "Request changes").title).toContain("Request changes");
  checkPlanTitles(card);
});

// The banner always offers Request changes. A surface without an answer box does not.
test("plan buttons name no number key where Request changes is not offered", () => {
  const actions = itemActions(plan, {
    answer: vi.fn(),
    fail: vi.fn(),
    navigate: { openUrl: vi.fn() } as never,
    sdk: {} as never,
  });
  const { container } = render(
    <>
      {actions.map((action) => (
        <ActionButton key={action.label} action={action} bannerKind="plan" />
      ))}
    </>,
  );
  U.noBtns(container, "Request changes");
  checkPlanTitles(container);
});

test("the keys that once triaged the queue do nothing", async () => {
  const { slot, inputsOf } = A.renderCaptainBanner(banner, { asks: [plan, second] });
  const card = await U.findId(slot, "captain-needs-you");
  U.toggleRow(plan.key);
  act(() => card.focus());
  expect(card.matches("[aria-keyshortcuts]")).toBe(false);
  expect(card.querySelector("[data-captain-hints], [aria-keyshortcuts]")).toBeNull();
  const letters = [..."1jklsohezfr "];
  for (const key of [...letters, "Enter", "Backspace", "ArrowLeft", "ArrowRight", "ArrowDown"]) {
    expect(U.key(card, key)).toBe(true);
    U.focused(card);
    expect(U.openKey()).toBe(plan.key);
  }
  await U.settle();
  for (const method of ["resolveAsk", "dismiss", "defer", "seeNote"])
    expect(inputsOf(method)).toEqual([]);
  expect(slot.inspection.navigateCalls).toEqual([]);
});

const passedShip = makeAsk({
  askKind: "ship",
  options: ["Ship", "Hold"],
  head: A.SHIP_HEAD,
  verdict: "passed",
});
const named = (option: string) =>
  makeAsk({ text: "Approve the plan · Board drag reorder", options: [option, "Revise"] });

test.each([
  ["a plan's Approve", plan, /^Approve/u, "Approve"],
  ["a change's Ship", passedShip, /^Ship/u, "Ship"],
  ["an option named Approve", named("Approve"), /^Approve/u, "Approve"],
  ["an option named Ship", named("Ship"), /^Ship/u, "Ship"],
  ["an option named Merge", named("Merge"), /^Merge/u, "Merge"],
  ["an option named Ship with spaces around it", named(" Ship "), /^\s*Ship/u, " Ship "],
] as const)("Enter never presses %s; a click does", async (_name, item, button, answer) => {
  const { card, inputsOf } = await open(item);
  act(() => card.focus());
  U.key(card, "Enter");
  const action = U.btn(card, button);
  act(() => action.focus());
  expect(U.key(action, "Enter")).toBe(false);
  expect(inputsOf("resolveAsk")).toEqual([]);
  fireEvent.click(action);
  if (item !== passedShip) return U.rpcInputs(inputsOf, "resolveAsk", [{ askId: "a1", answer }]);
  // Its review is not in, so the server looks first.
  await U.rpcInputs(inputsOf, "shipReady", [{ captainId: A.CAPTAIN, askIds: ["a1"] }]);
});

test.each([
  ["Hold", plan, /^Hold/u],
  ["Request changes", plan, /^Request changes/u],
  ["Request changes", passedShip, /^Request changes/u],
  ["an ordinary option", makeAsk(), /^Redis/u],
  ["Review in thread", A.makeBlocked({ plan: "Proposed changes" }), /^Review in thread/u],
] as const)("Enter presses %s, as on any button", async (_name, item, button) => {
  const { card } = await open(item);
  const action = U.btn(card, button);
  act(() => action.focus());
  // The browser turns an Enter that nothing prevented into a click.
  expect(U.key(action, "Enter")).toBe(true);
});

test("Review in thread opens the crew thread beside this one", async () => {
  const crew = A.makeBlocked({ plan: "Crew approval" });
  const { card, slot } = await open(crew);
  U.clickBtn(card, "Review in thread");
  U.toThread(slot, crew.threadId, { split: true });
});

/** The banner itself, or something in it: never the page, where a keyboard user starts over. */
const focusInBanner = () =>
  expect(document.activeElement?.closest("section[data-bb-plugin=captain]")).not.toBeNull();

test("opening and closing a row keeps focus on the button that does it", async () => {
  const { slot } = A.renderCaptainBanner(banner, { asks: [plan, second] });
  await U.findId(slot, "captain-needs-you");
  const toggle = () => U.row(plan.key).querySelector<HTMLElement>("button[aria-expanded]")!;
  for (const expanded of ["true", "false"]) {
    act(() => toggle().focus());
    fireEvent.click(toggle());
    expect(U.expanded(toggle())).toBe(expanded);
    U.focused(toggle());
  }
});

/** Remind me later over a server that drops the item, with `left` others behind it. */
async function openWith(left: number) {
  const items = [plan, ...[second].slice(0, left)] as QueueItem[];
  const view = A.renderCaptainBanner(banner, {
    asks: () => [...items],
    rpc: {
      defer: () => (items.shift(), { snoozedUntil: null, skipOrder: null }),
    },
  });
  await U.findId(view.slot, "captain-needs-you");
  if (U.openKey() !== plan.key) U.toggleRow(plan.key);
  return view;
}
const gone = () =>
  waitFor(() => expect(document.querySelector(`[data-captain-item="${plan.key}"]`)).toBeNull());

test.each([1, 0])("a time from the menu keeps focus in the banner, with %i left", async (left) => {
  const { inputsOf } = await openWith(left);
  U.pickLater(U.row(plan.key), /^In 1 hour/u);
  await gone();
  await waitFor(focusInBanner);
  expect(inputsOf("defer")).toHaveLength(1);
});

test("snoozing from Pick a time keeps focus in the banner", async () => {
  const { inputsOf } = await openWith(1);
  U.pickLater(U.row(plan.key), /^Pick a time/u);
  const dialog = await screen.findByTestId("captain-snooze-pick");
  U.clickBtn(dialog, "Snooze");
  await gone();
  await waitFor(focusInBanner);
  expect(inputsOf("defer")).toHaveLength(1);
});

test("Dismiss moves focus to the next item, then the one before, down to All clear", async () => {
  const blockers = ["n1", "n2", "n3"].map((id) =>
    A.makeNote({ id, noteKind: "blocker", text: `Blocker ${id}` }),
  );
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    notes: () => [...blockers],
    rpc: {
      dismiss: ({ key }: { key: string }) => {
        blockers.splice(
          blockers.findIndex((note) => note.key === key),
          1,
        );
        return { dismissedAt: Date.now() };
      },
    },
  });
  const card = await U.findId(slot, "captain-needs-you");
  const gone = (key: string) => waitFor(() => expect(rowOf(key)).toBeNull());
  const rowOf = (key: string) => card.querySelector(`[data-captain-item="${key}"]`);
  U.toggleRow("note:n2");
  U.dismiss("note:n2");
  await gone("note:n2");
  // The next one's title, never its Dismiss: a second press must not take that one off too.
  U.focused(U.row("note:n3").querySelector("button[aria-expanded]"));
  U.dismiss("note:n3");
  await gone("note:n3");
  // The one left opened by itself, so there is no button to its title.
  U.focused(U.row("note:n1").querySelector("h3"));
  U.dismiss("note:n1");
  await waitFor(() => U.hasText(card, "All clear"));
  U.focused(card);
  expect(inputsOf("dismiss")).toHaveLength(3);
});
