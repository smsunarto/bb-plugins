// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import * as A from "../../test/app-fixtures.ts";
import { swipeIntent } from "./triage.ts";
import { swipeBlocked } from "./triage-swipe.ts";
const { banner } = await A.loadCaptainSlots();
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
    if (mode === "send") U.clickBtn(slot, "Send now");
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
