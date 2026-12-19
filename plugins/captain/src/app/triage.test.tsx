// @vitest-environment jsdom
import { act, fireEvent, waitFor, screen, within } from "@testing-library/react";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import * as A from "../../test/app-fixtures.ts";
import { swipeIntent } from "./triage.ts";
import { swipeBlocked } from "./triage-swipe.ts";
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

test("right only answers plans and binary choices", () => {
  for (const item of [
    makeAsk({ askKind: "ship" }),
    makeAsk({ askKind: "access", steps: A.SAMPLE_STEPS }),
    A.makeHealth(),
    A.makeBlocked(),
    makeAsk({ options: ["A", "B", "C"] }),
    makeAsk({ options: ["A", "B", "C", "D"] }),
  ]) {
    expect(swipeIntent(item, true).type).toBe("skip");
    expect(swipeIntent(item, false).type).toBe("later");
  }
  for (const item of [plan, second, makeAsk()])
    expect(swipeIntent(item, true)).toMatchObject({ type: "answer", answer: item.options[0] });
  for (const noteKind of ["answer", "result"] as const)
    for (const right of [true, false])
      expect(swipeIntent(A.makeNote({ noteKind }), right).type).toBe("dismiss");
  expect(swipeIntent(A.makeNote({ noteKind: "blocker" }), false).type).toBe("dismiss");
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
test("horizontal code, editors, steps and dialogs pause swipe", () => {
  const root = document.createElement("div");
  root.innerHTML =
    "<pre></pre><textarea></textarea><div data-captain-steps></div><input><select></select><div contenteditable></div>";
  const pre = root.firstElementChild!;
  expect(swipeBlocked(pre, root)).toBe(false);
  Object.defineProperty(pre, "scrollWidth", { value: 300 });
  for (const child of root.children) expect(swipeBlocked(child, root)).toBe(true);
  const dialog = document.createElement("dialog");
  dialog.open = true;
  document.body.append(dialog);
  try {
    expect(swipeBlocked(root, root)).toBe(true);
  } finally {
    dialog.remove();
  }
});
function swipe(card: HTMLElement, dx: number, cancel = false) {
  Object.defineProperty(card, "clientWidth", { value: 350, configurable: true });
  card.setPointerCapture = vi.fn();
  const point = (clientX: number) => ({
    pointerId: 1,
    isPrimary: true,
    pointerType: "touch",
    button: 0,
    clientX,
    clientY: 80,
  });
  const dispatch = (type: string, props: ReturnType<typeof point>) =>
    fireEvent(card, Object.assign(new Event(type, { bubbles: true }), props));
  dispatch("pointerdown", point(20));
  dispatch("pointermove", point(20 + dx));
  expect(card.querySelector<HTMLElement>("[data-captain-panel]")?.style.transform).toContain(
    dx + "px",
  );
  if (cancel) dispatch("pointercancel", point(20 + dx));
  else dispatch("pointerup", point(20 + dx));
}
test.each(["timer", "send", "undo", "pagehide", "unmount"] as const)(
  "swipe hold and %s",
  async (mode) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const { card, slot, inputsOf } = await mount();
    swipe(card, 150, true);
    U.hasText(card, "Rollout");
    swipe(card, 150);
    U.hasText(card, "Approved", "Send now", "Second");
    await U.tick(2500);
    expect(inputsOf("resolveAsk")).toEqual([]);
    if (mode === "send") U.clickBtn(slot, /^Send now/u);
    if (mode === "undo") {
      U.key(card, "z");
      U.hasText(card, "Rollout");
    }
    if (mode === "unmount") slot.unmount();
    if (mode === "pagehide")
      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });
    if (mode !== "timer" && mode !== "undo")
      await waitFor(() => expect(inputsOf("resolveAsk")).toHaveLength(1));
    await U.tick(3000);
    expect(inputsOf("resolveAsk")).toEqual(
      mode === "undo" ? [] : [{ askId: "a1", answer: "Approve" }],
    );
  },
);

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

test("a rejected background approval preserves the next draft and offers a jump back", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [plan, { ...second, askKind: "plan", options: plan.options }],
    rpc: {
      resolveAsk: () => {
        throw new Error("No answer saved");
      },
    },
  });
  const card = await U.findId(slot, "captain-needs-you");
  act(() => card.focus());
  swipe(card, 150);
  U.key(card, "r");
  const field = slot.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Keep this draft" } });
  await U.tick(5100);
  await waitFor(() => U.hasText(slot.getByRole("alert"), "Rollout", "No answer saved"));
  U.focused(field);
  expect((field as HTMLTextAreaElement).value).toBe("Keep this draft");
  U.clickBtn(slot, "Review ask");
  U.hasText(card, "Rollout");
  expect(slot.queryByRole("alert")).toBeNull();
  U.clickBtn(slot, "Next item");
  U.clickBtn(slot, "Request changes");
  expect((slot.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this draft");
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

test.each(["left", "right", "later"])(
  "%s sees the next informing note without window focus",
  async (action) => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { slot, inputsOf } = A.renderCaptainBanner(banner, {
      asks: action === "later" ? [second] : [],
      notes: [
        ...(action === "later" ? [] : [A.makeNote({ id: "n1", text: "First" })]),
        A.makeNote({ id: "n2", text: "Second note" }),
      ],
    });
    const card = await U.findId(slot, "captain-needs-you");
    expect(inputsOf("seeNote")).toHaveLength(0);
    swipe(card, action === "right" ? 150 : -150);
    await waitFor(() =>
      expect(inputsOf("seeNote")).toEqual([{ captainId: A.CAPTAIN, noteId: "n2" }]),
    );
  },
);

test("undo the earlier of two independent holds, then send the second", async () => {
  const { card, slot, inputsOf } = await mount();
  swipe(card, 150);
  swipe(card, 150);
  const undo = card.querySelectorAll("[data-captain-undo-button]");
  expect(undo).toHaveLength(2);
  expect(slot.getAllByRole("button", { name: /^Send now/u })).toHaveLength(2);
  fireEvent.click(undo[0]!);
  U.hasText(card, "Rollout", "Answered “Redis”");
  U.clickBtn(slot, /^Send now/u);
  await waitFor(() => expect(inputsOf("resolveAsk")).toEqual([{ askId: "a2", answer: "Redis" }]));
});

test("keyboard undo cancels newest hold first", async () => {
  const { card } = await mount();
  swipe(card, 150);
  swipe(card, 150);
  U.key(card, "z");
  U.hasText(card, "Second", "Approved");
  U.key(card, "z");
  U.hasText(card, "Rollout");
});

test("drag mutates intent only on a side change", async () => {
  const { card } = await mount();
  card.setPointerCapture = vi.fn();
  const send = (type: string, clientX: number) =>
    fireEvent(
      card,
      Object.assign(new Event(type, { bubbles: true }), {
        pointerId: 1,
        isPrimary: true,
        pointerType: "touch",
        button: 0,
        clientX,
        clientY: 80,
      }),
    );
  send("pointerdown", 100);
  send("pointermove", 135);
  const pill = card.querySelector("[data-captain-intent]")!;
  const obs = new MutationObserver(() => {});
  obs.observe(pill, { childList: true, attributes: true });
  send("pointermove", 155);
  expect(obs.takeRecords()).toHaveLength(0);
  send("pointermove", 60);
  expect(pill.textContent).toBe("Snooze 1h");
  obs.disconnect();
  send("pointercancel", 60);
});

test.each(["snooze", "hold", "dismiss"])(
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
    if (action === "dismiss") U.clickBtn(slot, "Dismiss");
    else swipe(card, action === "hold" ? 150 : -150);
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

test.each([
  {
    scenario: "distinct titles",
    tasks: ["BBP-12", "BBP-13"],
    titles: ["Rollout", "Second"],
    prefixes: ["BBP-12", "BBP-13"],
  },
  {
    scenario: "identical titles across tasks",
    tasks: ["BBP-12", "BBP-13"],
    titles: ["Approve the plan", "Approve the plan"],
    prefixes: ["BBP-12", "BBP-13"],
  },
  {
    scenario: "same task and title",
    tasks: ["BBP-12", "BBP-12"],
    titles: ["Approve the plan", "Approve the plan"],
    prefixes: ["#a1 · BBP-12", "#a2 · BBP-12"],
  },
  {
    scenario: "taskless shared prefix",
    tasks: [null, null],
    titles: ["Approve the rollout plan for Android", "Approve the rollout plan for iOS"],
    prefixes: ["#a1", "#a2"],
  },
  {
    scenario: "taskless identical titles",
    tasks: [null, null],
    titles: ["Approve the plan", "Approve the plan"],
    prefixes: ["#a1", "#a2"],
  },
])(
  "simultaneous plan receipts lead with distinct identifiers for $scenario",
  async ({ tasks, titles, prefixes }) => {
    const asks = titles.map((text, i) => ({
      ...plan,
      id: "a" + (i + 1),
      key: "ask:a" + (i + 1),
      task: tasks[i] ?? null,
      text,
    }));
    const { slot } = A.renderCaptainBanner(banner, { asks });
    const card = await U.findId(slot, "captain-needs-you");
    swipe(card, 150);
    swipe(card, 150);
    for (const [index, name] of titles.entries()) {
      const receipt = prefixes[index] + " · Approved · " + name;
      const undo = U.btn(slot, "Undo " + receipt);
      const line = undo.parentElement?.querySelector("span[title]");
      expect(line?.textContent).toBe(receipt);
      expect(line?.getAttribute("title")).toBe(receipt);
      expect(line?.className).toContain("truncate");
      expect(U.btn(slot, "Send now: " + receipt)).toBeDefined();
    }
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
  act(() => deck.focus());
  U.key(deck, "e");
  expect(deck.querySelector("[data-captain-undo]")?.hasAttribute("popover")).toBe(false);
  U.key(deck, "z", { metaKey: true });
  U.hasText(deck, "Rollout");
  U.key(deck, "Escape");
  await waitFor(() => U.focused(screen.getByTestId("captain-needs-you")));
});
test("a held swipe survives closing and can be undone from the banner", async () => {
  const { deck, inputsOf } = await open();
  swipe(deck, 160);
  U.hasText(deck, "Approved", "Second");
  expect(document.querySelectorAll("[data-captain-undo]")).toHaveLength(1);
  U.key(deck, "Escape");
  const bannerRoot = screen.getByTestId("captain-needs-you");
  act(() => bannerRoot.focus());
  U.key(bannerRoot, "z");
  U.hasText(bannerRoot, "Rollout");
  expect(inputsOf("resolveAsk")).toEqual([]);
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
test("guided steps own the gesture and do not expose numeric answers", async () => {
  overlay();
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: [makeAsk({ askKind: "access", steps: A.SAMPLE_STEPS })],
  });
  await U.findId(slot, "captain-needs-you");
  U.clickBtn(slot, "Open review deck");
  const deck = within(await screen.findByRole("dialog")).getByRole("toolbar");
  expect(swipeBlocked(deck.querySelector("[data-captain-steps]")!, deck)).toBe(true);
  U.key(deck, "1");
  expect(inputsOf("resolveAsk")).toEqual([]);
});
