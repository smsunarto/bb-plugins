// @vitest-environment jsdom
import { act, fireEvent, waitFor, screen, within } from "@testing-library/react";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import * as A from "../../test/app-fixtures.ts";
const { banner, app, overview } = await A.loadCaptainSlots();
const { ui: U, makeAsk } = A;
const plan = makeAsk({
  askKind: "plan",
  text: "Rollout",
  options: ["Approve", "Request changes", "Hold"],
});
const second = makeAsk({ id: "a2", askKind: "improve", text: "Second" });
afterEach(() => {
  A.cleanupBannerTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mount() {
  const view = A.renderCaptainBanner(banner, { asks: [plan, second] });
  const card = await U.findId(view.slot, "captain-needs-you");
  act(() => card.focus());
  return { ...view, card };
}
test("focused triage, editor isolation, escape, dismiss, undo and snooze", async () => {
  const { card, slot, inputsOf } = await mount();
  U.hasText(card, "J/K next", "R revise");
  U.key(card, "j");
  U.hasText(card, "Second");
  U.key(card, "k");
  U.key(card, " ");
  expect(U.btn(slot, "Close plan")).toBeDefined();
  U.key(card, "Escape");
  expect(U.btn(slot, "Read plan")).toBeDefined();
  U.key(card, "r");
  const field = slot.getByRole("textbox");
  U.focused(field);
  U.key(field, "1");
  U.key(field, "e");
  U.key(field, "Escape");
  expect(inputsOf("resolveAsk")).toEqual([]);
  act(() => card.focus());
  U.key(card, "e");
  U.hasText(card, "Second", "Undo");
  U.key(card, "z", { ctrlKey: true });
  U.hasText(card, "Rollout");
  U.key(card, "Backspace");
  U.key(card, "z", { metaKey: true });
  expect(inputsOf("dismiss")).toEqual([]);
  U.key(card, "h");
  await waitFor(() => expect(inputsOf("defer")).toHaveLength(1));
});
test.each(["Approve", "Ship", "Merge", " Ship "])(
  "toolbar and button reject implicit %s",
  async (label) => {
    const { slot, inputsOf } = A.renderCaptainBanner(banner, {
      asks: [
        makeAsk({ text: "Approve the plan · Board drag reorder", options: [label, "Revise"] }),
      ],
    });
    const card = await U.findId(slot, "captain-needs-you");
    expect(card.getAttribute("aria-keyshortcuts")).not.toContain("Enter");
    U.noText(card, "R revise");
    act(() => card.focus());
    U.key(card, "Enter");
    const action = card.querySelector<HTMLButtonElement>("[data-captain-answers] button")!;
    act(() => action.focus());
    expect(fireEvent.keyDown(action, { key: "Enter" })).toBe(false);
    expect(inputsOf("resolveAsk")).toEqual([]);
    U.key(action, "1");
    await waitFor(() => expect(inputsOf("resolveAsk")).toEqual([{ askId: "a1", answer: label }]));
  },
);

test("crew plans have no revision shortcut", async () => {
  const { slot } = A.renderCaptainBanner(banner, {
    crew: [A.makeBlocked({ plan: "A crew plan" })],
  });
  U.noText(await U.findId(slot, "captain-needs-you"), "R revise");
});

test("navigation retains keyboard focus across changing action sets and persistent steppers", async () => {
  const { card, slot } = await mount();
  const approve = U.btn(slot, "Approve");
  act(() => approve.focus());
  U.key(approve, "j");
  U.focused(card);
  U.key(card, "k");
  U.hasText(card, "Rollout");
  const next = U.btn(slot, "Next item");
  act(() => next.focus());
  fireEvent.click(next);
  U.focused(next);
});

test.each(["dismiss", "snooze", "skip"])(
  "%s sees the next informing note without window focus",
  async (action) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { slot, inputsOf } = A.renderCaptainBanner(banner, {
      asks: action !== "dismiss" ? [second] : [],
      notes: [
        ...(action !== "dismiss" ? [] : [A.makeNote({ id: "n1", text: "First" })]),
        A.makeNote({ id: "n2", text: "Second note" }),
      ],
    });
    const card = await U.findId(slot, "captain-needs-you");
    expect(inputsOf("seeNote")).toHaveLength(0);
    act(() => card.focus());
    if (action === "dismiss") U.clickBtn(slot, "Dismiss");
    else U.key(card, action === "skip" ? "s" : "h");
    await waitFor(() =>
      expect(inputsOf("seeNote")).toEqual([{ captainId: A.CAPTAIN, noteId: "n2" }]),
    );
  },
);

test.each(["snooze", "dismiss"])(
  "%s sees the note promoted from the current ask",
  async (action) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const task = "BBP-12";
    const { slot, inputsOf } = A.renderCaptainBanner(banner, {
      asks: [{ ...second, task }],
      notes: [A.makeNote({ task, noteKind: "result", text: "New result" })],
    });
    const card = await U.findId(slot, "captain-needs-you");
    U.hasText(card, "related note");
    expect(inputsOf("seeNote")).toEqual([]);
    act(() => card.focus());
    if (action === "dismiss") U.clickBtn(slot, "Dismiss");
    else U.key(card, "h");
    await waitFor(() => U.hasText(card, "New result"));
    await waitFor(() =>
      expect(inputsOf("seeNote")).toEqual([{ captainId: A.CAPTAIN, noteId: "n1" }]),
    );
  },
);

test.each([
  { name: "Hold", asks: [plan], crew: [], safe: true },
  { name: "Request changes", asks: [plan], crew: [], safe: true },
  { name: "Approve", asks: [plan], crew: [], safe: false },
  {
    name: "Review in thread",
    asks: [],
    crew: [A.makeBlocked({ plan: "Proposed changes" })],
    safe: true,
  },
  ...["Ship", "Don’t ship"].map((name) => ({
    name,
    asks: [
      makeAsk({
        askKind: "ship",
        options: ["Ship", "Hold"],
        head: "a".repeat(40),
        verdict: "passed",
      }),
    ],
    crew: [],
    safe: name !== "Ship",
  })),
])(
  "Enter on focused $name retains only safe native activation",
  async ({ name, asks, crew, safe }) => {
    const { slot, inputsOf } = A.renderCaptainBanner(banner, { asks, crew });
    await U.findId(slot, "captain-needs-you");
    const button = U.btn(slot, new RegExp("^" + name, "u"));
    act(() => button.focus());
    expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(safe);
    expect(inputsOf("resolveAsk")).toEqual([]);
  },
);

test("plan expansion and editing release the fixed deck, stepping restores it", async () => {
  const { card } = await mount();
  const fixed = () => card.getAttribute("data-captain-fixed");
  expect(fixed()).toBe("true");
  U.key(card, " ");
  expect(fixed()).toBe("false");
  U.key(card, "j");
  expect(fixed()).toBe("true");
  U.key(card, "k");
  U.key(card, "r");
  expect(fixed()).toBe("false");
});

import { closeDeck } from "./triage-deck.tsx";
afterEach(() => act(() => closeDeck()));
afterAll(() => vi.unstubAllGlobals());
function overlay() {
  vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (value: string) => value });
  A.renderCaptainSlot(app.appOverlays.find((x) => x.id === "triage")!);
}
async function open() {
  overlay();
  const view = await mount();
  U.key(view.card, "f");
  const dialog = await screen.findByRole("dialog");
  const deck = within(dialog).getByRole("toolbar");
  U.focused(deck);
  return { ...view, dialog, deck };
}
test("deck immediately owns keys, isolates feedback and restores the banner", async () => {
  const { deck, dialog, inputsOf } = await open();
  expect(deck.querySelector("[data-plan-preview]")).toBeTruthy();
  expect(within(dialog).queryByText("Read plan")).toBeNull();
  U.key(deck, "Enter");
  U.key(deck, "j");
  U.hasText(deck, "Second");
  U.key(deck, "ArrowLeft");
  U.key(deck, "r");
  const field = within(dialog).getByRole("textbox");
  U.key(field, "1");
  U.key(field, "Escape");
  expect(inputsOf("resolveAsk")).toEqual([]);
  const revise = within(dialog).getByRole("button", { name: "Request changes" });
  U.focused(revise);
  U.key(revise, "j");
  U.hasText(deck, "Second");
  U.key(deck, "k");
  U.key(deck, "e");
  expect(deck.querySelector("[data-captain-undo]")?.hasAttribute("popover")).toBe(false);
  U.key(deck, "z", { metaKey: true });
  U.hasText(deck, "Rollout");
  U.key(deck, "Escape");
  await waitFor(() => U.focused(screen.getByTestId("captain-needs-you")));
});
test.each(["command", "overview", "button"])("open the registered deck via %s", async (source) => {
  overlay();
  const asks = [makeAsk({ optionDetails: ["Easy rollback", "Less storage"] })];
  const { slot } = A.renderCaptainBanner(banner, { asks });
  await U.findId(slot, "captain-needs-you");
  if (source === "command") {
    const command = app.commands.find((x) => x.title === "Captain: Open triage deck")!;
    act(() => {
      void command.run({ threadId: A.CAPTAIN } as never);
    });
  } else if (source === "overview") {
    const tab = A.renderCaptainOverview(overview, { rpc: A.buildBannerRpc({ asks }) });
    fireEvent.click(await tab.findByRole("button", { name: "Review" }));
  } else U.clickBtn(slot, "Open review deck");
  const deck = await screen.findByRole("dialog");
  U.hasText(deck, "Easy rollback", "Less storage");
  expect(deck.querySelector("[role=toolbar]")?.getAttribute("aria-keyshortcuts")).not.toContain(
    "Enter",
  );
});
test("deck marks the regrouped note seen, keeps Undo at All clear and restores the note", async () => {
  overlay();
  const task = "OPS-1";
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: [{ ...second, task }],
    notes: [A.makeNote({ task, noteKind: "result", text: "New result" })],
  });
  await U.findId(slot, "captain-needs-you");
  U.clickBtn(slot, "Open review deck");
  const dialog = await screen.findByRole("dialog");
  const deck = within(dialog).getByRole("toolbar");
  expect(inputsOf("seeNote")).toEqual([]);
  U.key(deck, "Backspace");
  await waitFor(() => expect(inputsOf("seeNote")).toHaveLength(1));
  U.key(deck, "e");
  U.hasText(dialog, "All clear", "Done", "Undo");
  U.key(within(dialog).getByRole("toolbar"), "z");
  U.hasText(dialog, "Second", "1 related note");
});
test("deck sends feedback once with Ctrl+Enter and moves to the next ask", async () => {
  const { deck, dialog, inputsOf } = await open();
  U.key(deck, "r");
  const editor = within(dialog).getByRole("textbox");
  fireEvent.change(editor, { target: { value: "Include the rollback." } });
  U.key(editor, "Enter", { ctrlKey: true });
  await waitFor(() => U.hasText(deck, "Second"));
  expect(inputsOf("resolveAsk")).toEqual([
    expect.objectContaining({ askId: "a1", feedback: "Include the rollback." }),
  ]);
});
test("guided steps ignore numeric answers", async () => {
  overlay();
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: [makeAsk({ askKind: "access", steps: A.SAMPLE_STEPS })],
  });
  await U.findId(slot, "captain-needs-you");
  U.clickBtn(slot, "Open review deck");
  const deck = within(await screen.findByRole("dialog")).getByRole("toolbar");
  U.key(deck, "1");
  expect(inputsOf("resolveAsk")).toEqual([]);
});

async function launch(options: Parameters<typeof A.renderCaptainBanner>[1]) {
  overlay();
  const view = A.renderCaptainBanner(banner, options);
  await U.findId(view.slot, "captain-needs-you");
  U.clickBtn(view.slot, "Open review deck");
  const dialog = await screen.findByRole("dialog");
  return { ...view, dialog, deck: within(dialog).getByRole("toolbar") };
}

test.each(["crew", "notes", "activeTasks"])("checking queue until %s settles", async (method) => {
  let finish: () => void = () => {};
  const pending = new Promise((resolve) => {
    finish = () => resolve(method === "activeTasks" ? A.EMPTY_TASKS : { items: [] });
  });
  const { dialog, deck } = await launch({ asks: [plan], rpc: { [method]: () => pending } });
  U.key(deck, "e");
  U.noText(dialog, "All clear");
  U.hasText(dialog, "Checking queue");
  finish();
  await waitFor(() => U.hasText(dialog, "All clear"));
});

test("Space scrolls the deck but leaves a summary to its native disclosure", async () => {
  const { deck } = await launch({
    asks: [plan],
    notes: [A.makeNote({ task: plan.task, noteKind: "result" })],
  });
  const body = deck.querySelector<HTMLElement>("[data-captain-body]")!;
  body.scrollBy = vi.fn();
  expect(U.key(deck, " ")).toBe(false);
  const summary = deck.querySelector("summary")!;
  act(() => summary.focus());
  expect(U.key(summary, " ")).toBe(true);
  expect(body.scrollBy).toHaveBeenCalledTimes(1);
});

test("compact close restores the banner toolbar", async () => {
  const restore = A.mockMatchMedia((media) => media.includes("767"));
  try {
    const { dialog } = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close review deck" }));
    await waitFor(() => U.focused(screen.getByTestId("captain-needs-you")));
  } finally {
    restore();
  }
});

function pressEnter(button: HTMLElement) {
  act(() => button.focus());
  if (U.key(button, "Enter")) fireEvent.click(button);
}

test.each(["o", "Enter"])("crew plan navigation via %s releases the split pane", async (key) => {
  const crew = A.makeBlocked({ plan: "Crew approval" });
  const { deck, slot } = await launch({ crew: [crew] });
  if (key === "o") U.key(deck, key);
  else pressEnter(within(deck).getByRole("button", { name: "Review in thread" }));
  U.toThread(slot, crew.threadId, { split: true });
  expect(getComputedStyle(document.body).pointerEvents).not.toBe("none");
  const field = document.body.appendChild(document.createElement("textarea"));
  try {
    act(() => field.focus());
    await act(() => U.settle(40));
    U.focused(field);
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    field.remove();
  }
});

test.each(["plan", "ship"])(
  "deck Enter protects approval and allows the safe %s option",
  async (kind) => {
    const { deck, inputsOf } = await launch({
      asks: [kind === "plan" ? plan : A.makeShipAsk(A.makeShipSummary())],
    });
    const [approve, hold] = kind === "plan" ? ["Approve", "Hold"] : ["Ship", "Don’t ship"];
    pressEnter(within(deck).getByRole("button", { name: new RegExp("^" + approve) }));
    expect(inputsOf("resolveAsk")).toEqual([]);
    pressEnter(within(deck).getByRole("button", { name: new RegExp("^" + hold) }));
    await waitFor(() =>
      expect(inputsOf("resolveAsk")).toEqual([expect.objectContaining({ answer: "Hold" })]),
    );
  },
);

vi.mock(import("@get-bb/plugin-sdk/app"), async (original) => {
  const { createPortal } = await import("react-dom");
  return {
    ...(await original()),
    experimental_ImageLightbox: (props) =>
      createPortal(
        <dialog open aria-label={props.title}>
          <button type="button" onClick={props.onClose}>
            Close viewer
          </button>
        </dialog>,
        document.body,
      ),
  };
});

test("Ship evidence temporarily owns the modal and isolates its keys", async () => {
  overlay();
  const { slot, inputsOf } = A.renderShipBanner(banner, {
    ask: { evidence: A.previewRefs },
    rpc: A.previewRpc,
  });
  await U.findId(slot, "captain-needs-you");
  U.clickBtn(slot, "Open review deck");
  fireEvent.click(await screen.findByRole("button", { name: "Preview evidence (2)" }));
  fireEvent.load(await screen.findByAltText("Report evidence 1 of 2"));
  fireEvent.click(screen.getByRole("button", { name: "Open evidence 1 of 2" }));
  const close = await screen.findByRole("button", { name: "Close viewer" });
  expect(screen.queryByRole("toolbar")).toBeNull();
  act(() => close.focus());
  for (const key of ["1", "e", "j", "ArrowRight"]) U.key(close, key);
  fireEvent.click(close);
  const restored = await screen.findByRole("toolbar");
  U.hasText(restored, "Hide preview");
  expect(inputsOf("resolveAsk")).toEqual([]);
  expect(restored.querySelector("[data-captain-undo]")).toBeNull();
});

test.each(["crew", "same", "desktop"])(
  "only compact cross-thread navigation resumes the deck on return (%s)",
  async (mode) => {
    const restore = A.mockMatchMedia((media) => mode !== "desktop" && media.includes("767"));
    try {
      const crew = A.makeBlocked({
        plan: "Crew approval",
        threadId: mode === "same" ? A.CAPTAIN : "thr_crew",
      });
      const { slot, deck } = await launch({ crew: [crew] });
      U.key(deck, "o");
      U.toThread(slot, crew.threadId, { split: true });
      await act(() => U.settle());
      expect(screen.queryByRole("dialog")).toBeNull();
      slot.unmount();
      const other = A.renderCaptainBanner(banner, {
        threadId: "thr_other",
        captains: ["thr_other"],
        asks: [plan],
      });
      await U.findId(other.slot, "captain-needs-you");
      expect(screen.queryByRole("dialog")).toBeNull();
      other.slot.unmount();
      A.renderCaptainBanner(banner, { crew: [crew] });
      await screen.findByTestId("captain-needs-you");
      await act(() => U.settle());
      expect(!!screen.queryByRole("dialog")).toBe(mode === "crew");
    } finally {
      restore();
    }
  },
);
