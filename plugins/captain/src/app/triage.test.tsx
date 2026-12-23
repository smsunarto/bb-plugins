// @vitest-environment jsdom
import { act, fireEvent, render, waitFor, screen, within } from "@testing-library/react";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import * as A from "../../test/app-fixtures.ts";
const { banner, app, overview } = await A.loadCaptainSlots();
const { ActionButton, itemActions } = await import("./banner.tsx");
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
function snooze(card: HTMLElement) {
  const trigger = within(card).getByRole("button", { name: "Remind me later" });
  act(() => trigger.focus());
  U.key(trigger, "Enter");
  fireEvent.click(
    screen.getAllByRole("menuitem").find((item) => item.textContent?.startsWith("In 1 hour"))!,
  );
}
function checkPlanTitles(root: HTMLElement) {
  for (const button of within(root).getAllByRole("button"))
    expect(button.title).not.toMatch(/ \([1-9]\)$/u);
  expect(U.btn(root, "Hold").title).toBe("Hold — the plan waits; nothing starts");
}

test.each(["banner", "deck"])("%s plan buttons omit numeric key hints", async (surface) => {
  const root = surface === "deck" ? (await open()).deck : (await mount()).card;
  for (const name of ["Approve", "Request changes", "Hold"])
    expect(U.btn(root, name).title).toContain(name);
  checkPlanTitles(root);
});

// Both surfaces supply a revision handler. Exercise the shared buttons without one too.
test("plan buttons omit numeric key hints when Request changes is unavailable", () => {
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
  expect(U.btn(container, "Approve").title).toContain("Approve");
  checkPlanTitles(container);
});

test.each(["banner", "deck"])("%s ignores former triage keys", async (surface) => {
  const view = surface === "deck" ? await open() : await mount();
  const root = "deck" in view ? (view.deck as HTMLElement) : view.card;
  U.focused(root);
  expect(root.matches("[aria-keyshortcuts]")).toBe(false);
  expect(root.querySelector("[data-captain-hints],[aria-keyshortcuts]")).toBeNull();
  for (const key of [
    "1",
    "j",
    "k",
    "l",
    "s",
    "o",
    "h",
    "e",
    "z",
    "f",
    "r",
    " ",
    "Enter",
    "Backspace",
    "ArrowLeft",
    "ArrowRight",
  ]) {
    expect(U.key(root, key)).toBe(true);
    U.focused(root);
    U.hasText(root, "Rollout");
  }
  await U.settle();
  for (const method of ["resolveAsk", "dismiss", "defer"])
    expect(view.inputsOf(method)).toEqual([]);
  expect(view.slot.inspection.navigateCalls).toEqual([]);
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
    act(() => card.focus());
    U.key(card, "Enter");
    const action = card.querySelector<HTMLButtonElement>("[data-captain-answers] button")!;
    act(() => action.focus());
    expect(fireEvent.keyDown(action, { key: "Enter" })).toBe(false);
    expect(inputsOf("resolveAsk")).toEqual([]);
    fireEvent.click(action);
    await waitFor(() => expect(inputsOf("resolveAsk")).toEqual([{ askId: "a1", answer: label }]));
  },
);

test("navigation retains keyboard focus across changing action sets and persistent steppers", async () => {
  const { card, slot } = await mount();
  const approve = U.btn(slot, "Approve");
  act(() => approve.focus());
  U.clickBtn(card, "Next item");
  U.focused(card);
  U.clickBtn(card, "Previous item");
  U.hasText(card, "Rollout");
  const next = U.btn(slot, "Next item");
  act(() => next.focus());
  fireEvent.click(next);
  U.focused(next);
});

test.each(["dismiss", "snooze"])(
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
    else snooze(card);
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
    else snooze(card);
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
  expect(card.className).toContain("min(460px,55dvh,var(--room))");
  expect(card.querySelector("[data-captain-title]")?.className).toContain("font-medium");
  const fixed = () => card.getAttribute("data-captain-fixed");
  expect(fixed()).toBe("true");
  U.clickBtn(card, "Read plan");
  expect(fixed()).toBe("false");
  U.clickBtn(card, "Next item");
  expect(fixed()).toBe("true");
  U.clickBtn(card, "Previous item");
  U.clickBtn(card, "Request changes");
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
  U.clickBtn(view.slot, "Open review deck");
  const dialog = await screen.findByRole("dialog");
  const deck = within(dialog).getByRole("toolbar");
  U.focused(deck);
  return { ...view, dialog, deck };
}
test("deck steps through items, isolates feedback and restores the banner", async () => {
  const { deck, dialog, inputsOf } = await open();
  expect(deck.querySelector("[data-plan-preview]")).toBeTruthy();
  expect(within(dialog).queryByText("Read plan")).toBeNull();
  U.clickBtn(deck, "Next item");
  U.hasText(deck, "Second");
  U.clickBtn(deck, "Previous item");
  U.clickBtn(deck, "Request changes");
  const field = within(dialog).getByRole("textbox");
  U.key(field, "1");
  U.key(field, "Escape");
  expect(inputsOf("resolveAsk")).toEqual([]);
  const revise = within(dialog).getByRole("button", { name: "Request changes" });
  U.focused(revise);
  U.clickBtn(deck, "Next item");
  U.hasText(deck, "Second");
  U.clickBtn(deck, "Previous item");
  U.clickBtn(deck, "Dismiss");
  expect(U.undoNode()).toBeNull();
  U.hasText(deck, "Second");
  U.key(deck, "Escape");
  await waitFor(() => U.focused(screen.getByTestId("captain-needs-you")));
});
test("a lightbox left open does not open again on the next item", async () => {
  overlay();
  const asks = ["one", "two"].map((name, i) =>
    makeAsk({ id: `a${i + 1}`, text: name, detail: A.itemImage(String(i + 1), name) }),
  );
  const { slot } = A.renderCaptainBanner(banner, { asks, rpc: A.imageRpc });
  await U.findId(slot, "captain-needs-you");
  U.clickBtn(slot, "Open review deck");
  const deck = within(await screen.findByRole("dialog")).getByRole("toolbar");
  fireEvent.load(await within(deck).findByAltText("one"));
  U.clickBtn(deck, "Open image: one");
  // The deck steps aside for the viewer, and the queue may move on meanwhile.
  const viewer = () => deck.querySelector("[data-captain-lightbox]");
  expect(viewer()).toBeTruthy();
  U.clickBtn(deck, "Next item");
  await within(deck).findByAltText("two");
  expect(viewer()).toBeNull();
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
});
test("deck marks the regrouped note seen and reaches All clear", async () => {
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
  U.clickBtn(deck, "Dismiss");
  await waitFor(() => expect(inputsOf("seeNote")).toHaveLength(1));
  U.clickBtn(deck, "Dismiss");
  U.hasText(dialog, "All clear", "Done");
  expect(U.undoNode()).toBeNull();
});
test("deck sends feedback once with Ctrl+Enter and moves to the next ask", async () => {
  const { deck, dialog, inputsOf } = await open();
  U.clickBtn(deck, "Request changes");
  const editor = within(dialog).getByRole("textbox");
  fireEvent.change(editor, { target: { value: "Include the rollback." } });
  U.key(editor, "Enter", { ctrlKey: true });
  await waitFor(() => U.hasText(deck, "Second"));
  expect(inputsOf("resolveAsk")).toEqual([
    expect.objectContaining({ askId: "a1", feedback: "Include the rollback." }),
  ]);
});
async function launch(options: Parameters<typeof A.renderCaptainBanner>[1]) {
  overlay();
  const view = A.renderCaptainBanner(banner, options);
  await U.findId(view.slot, "captain-needs-you");
  U.clickBtn(view.slot, "Open review deck");
  const dialog = await screen.findByRole("dialog");
  return { ...view, dialog, deck: within(dialog).getByRole("toolbar") };
}

test.each(["crew", "notes"])("review deck waits for %s before opening", async (method) => {
  overlay();
  const pending = A.deferred<{ items: never[] }>();
  const read = vi.fn(() => pending.promise);
  const { slot } = A.renderCaptainBanner(banner, { asks: [plan], rpc: { [method]: read } });
  await waitFor(() => expect(read).toHaveBeenCalled());
  await U.settle();
  expect(slot.queryByRole("button", { name: "Open review deck" })).toBeNull();
  await act(async () => pending.resolve({ items: [] }));
  await U.findId(slot, "captain-needs-you");
  U.clickBtn(slot, "Open review deck");
  const dialog = await screen.findByRole("dialog");
  U.clickBtn(within(dialog).getByRole("toolbar"), "Dismiss");
  await waitFor(() => U.hasText(dialog, "All clear"));
});

test("checking queue until active tasks settle", async () => {
  const pending = A.deferred<typeof A.EMPTY_TASKS>();
  const { dialog, deck } = await launch({
    asks: [plan],
    rpc: { activeTasks: () => pending.promise },
  });
  U.clickBtn(deck, "Dismiss");
  U.noText(dialog, "All clear");
  U.hasText(dialog, "Checking queue");
  pending.resolve(A.EMPTY_TASKS);
  await waitFor(() => U.hasText(dialog, "All clear"));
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

test.each(["click", "Enter"])(
  "crew plan navigation via %s releases the split pane",
  async (key) => {
    const crew = A.makeBlocked({ plan: "Crew approval" });
    const { deck, slot } = await launch({ crew: [crew] });
    if (key === "click") U.clickBtn(deck, "Review in thread");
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
  },
);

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
  const { RenderedMarkdown } = await import("../../test/rendered-markdown.ts");
  return {
    ...(await original()),
    Markdown: RenderedMarkdown as never,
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

test("An image of a ship question temporarily owns the modal and isolates its keys", async () => {
  overlay();
  const { slot, inputsOf } = A.renderShipBanner(banner, {
    ask: { detail: `Why\n\n${A.itemImage("1", "one")}` },
    rpc: A.imageRpc,
  });
  await U.findId(slot, "captain-needs-you");
  U.clickBtn(slot, "Open review deck");
  fireEvent.load(await screen.findByAltText("one"));
  fireEvent.click(screen.getByRole("button", { name: "Open image: one" }));
  const close = await screen.findByRole("button", { name: "Close viewer" });
  expect(screen.queryByRole("toolbar")).toBeNull();
  act(() => close.focus());
  for (const key of ["1", "e", "j", "ArrowRight"]) U.key(close, key);
  fireEvent.click(close);
  const restored = await screen.findByRole("toolbar");
  expect(restored.querySelector("img")).toBeTruthy();
  expect(inputsOf("resolveAsk")).toEqual([]);
  expect(U.undoNode(restored)).toBeNull();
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
      U.clickBtn(deck, "Review in thread");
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

test("Read full plan opens the same ask in the deck and keeps feedback editable", async () => {
  overlay();
  const { slot, inputsOf } = await mount();
  U.clickBtn(slot, "Read full plan");
  const dialog = await screen.findByRole("dialog");
  expect(dialog.querySelector("[data-plan-preview]")).toBeTruthy();
  U.clickBtn(dialog, "Request changes");
  const box = within(dialog).getByRole("textbox") as HTMLTextAreaElement;
  U.change(box, "Interview each player");
  expect(box.value).toBe("Interview each player");
  U.key(box, "Escape");
  expect(inputsOf("resolveAsk")).toEqual([]);
});
