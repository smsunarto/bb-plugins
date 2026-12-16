// @vitest-environment jsdom
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DISMISS_UNDO_MS, type AskItem, type NoteKind, type QueueItem } from "../contract/queue.ts";
import {
  CAPTAIN,
  SAMPLE_STEPS,
  cleanupBannerTest,
  loadCaptainSlots,
  makeAsk,
  makeBlocked,
  makeHealth,
  makeNote,
  renderCaptainBanner,
} from "../../test/app-fixtures.ts";

const { banner } = await loadCaptainSlots();
Element.prototype.scrollIntoView ??= () => undefined;

afterEach(() => {
  cleanupBannerTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOW = Date.now();
const A1 = { captainId: CAPTAIN, key: "ask:a1" };
const ask = (overrides: Partial<AskItem> = {}): QueueItem =>
  makeAsk({ detail: "Builds re-download deps.", since: NOW - 40 * 60_000, ...overrides });
const decision = ask();
const note = (id: string, noteKind: NoteKind, text: string) =>
  makeNote({ id, noteKind, text, since: NOW - 5 * 60_000 });
const blocked = (extra: Partial<QueueItem & { kind: "blocked" }> = {}): QueueItem =>
  makeBlocked({ since: NOW, ...extra });

/** One item of each kind the banner shows, by name. */
const KINDS: Record<string, QueueItem> = {
  decision,
  improve: ask({ askKind: "improve" }),
  access: ask({
    askKind: "access",
    options: ["Done", "Can't now"],
    link: { url: "https://linear.app/login", label: "Sign in to Linear", bbBrowser: false },
  }),
  ship: ask({
    askKind: "ship",
    text: "Ship PLUG-8: Render PR images",
    options: ["Ship", "Hold"],
    head: "a".repeat(40),
    verdict: "passed",
  }),
  plan: ask({
    askKind: "plan",
    text: "Approve the cache plan",
    detail: "# Plan\n\n1. Add Redis.",
    options: ["Approve", "Request changes", "Hold"],
  }),
  steps: ask({
    askKind: "access",
    text: "Set up the Convex project",
    options: [],
    steps: SAMPLE_STEPS,
  }),
  "blocked approval": blocked(),
  "blocked secret": blocked({
    interactionKind: "plugin",
    title: "secrets request: UNITY_TOKEN",
    secret: { names: ["UNITY_TOKEN"], purpose: "Build the game" },
  }),
  "blocked sudo": blocked({
    title: "sudo request",
    interactionKind: "plugin",
    sudo: { command: "pacman -S ffmpeg", host: "Dev PC", purpose: null },
  }),
  "blocked plan": blocked({ plan: "# Plan\n\nShip it." }),
  health: makeHealth({ since: NOW }),
  "answer note": note("n1", "answer", "Tasks reads use one index"),
  "result note": note("n2", "result", "The share button shipped"),
  "blocker note": note("n3", "blocker", "Dev Mac is offline"),
};

const TWO_ASKS: QueueItem[] = [
  decision,
  ask({ id: "a2", askKind: "improve", text: "Trim the logs", detail: "Logs grow without bound." }),
];

/**
 * The banner over a fake server holding `items` in their reads; a Dismiss
 * takes its item off the server unless `refuse` names it, which throws that
 * reason instead. Pass the `server` of an earlier render to come back to it.
 */
function render(
  items: QueueItem[],
  refuse: Record<string, string> = {},
  shared?: Record<"asks" | "crew" | "notes", QueueItem[]>,
) {
  const server = shared ?? {
    asks: items.filter((each) => each.kind === "ask"),
    crew: items.filter((each) => each.kind === "blocked" || each.kind === "health"),
    notes: items.filter((each) => each.kind === "note"),
  };
  const { slot, inputsOf } = renderCaptainBanner(banner, {
    asks: () => [...server.asks],
    crew: () => [...server.crew],
    notes: () => [...server.notes],
    rpc: {
      dismiss: ({ key }: { key: string }) => {
        if (refuse[key] !== undefined) throw new Error(refuse[key]);
        for (const read of ["asks", "crew", "notes"] as const)
          server[read] = server[read].filter((each) => each.key !== key);
        return { dismissedAt: NOW };
      },
    },
  });
  /** Answer it elsewhere: the server's reads no longer hold it. */
  const answerElsewhere = (key: string) => {
    server.asks = server.asks.filter((each) => each.key !== key);
  };
  const expectDismissed = (expected: unknown[]) =>
    waitFor(() => expect(inputsOf("dismiss")).toEqual(expected));
  return { slot, of: inputsOf, answerElsewhere, server, expectDismissed };
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
/** Let the Undo window pass for every Dismiss made so far. */
const passWindow = () => advance(DISMISS_UNDO_MS + 10);
const fakeTimers = () =>
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
const clickDismiss = (root: HTMLElement) =>
  fireEvent.click(within(root).getByRole("button", { name: "Dismiss" }));
const clickUndo = (undo: HTMLElement) =>
  fireEvent.click(within(undo).getByRole("button", { name: "Undo" }));
const failedNodes = () => [...document.querySelectorAll("[data-captain-dismiss-failed]")];
const undoNode = () => document.querySelector("[data-captain-undo]");

async function renderTwoAndDismissFirst() {
  fakeTimers();
  const rendered = render(TWO_ASKS);
  const card = await rendered.slot.findByTestId("captain-needs-you");
  await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
  clickDismiss(card);
  return { ...rendered, card };
}

describe("every banner item has Dismiss", () => {
  test.each(Object.entries(KINDS))("%s", async (_name, item) => {
    const card = await render([item]).slot.findByTestId("captain-needs-you");
    const dismiss = await within(card).findByRole("button", { name: "Dismiss" });
    // The note footer's look: one shared text action with the press states.
    expect(dismiss.hasAttribute("data-captain-dismiss")).toBe(true);
    expect(dismiss.className).toContain("active:opacity-75");
    expect(dismiss.className).toContain("text-muted-foreground");
    expect(dismiss.closest("[data-captain-answer-row], [data-captain-step-nav]")).not.toBeNull();
  });
});

describe("Dismiss holds for the Undo window, then sends once", () => {
  test("a second dismissal reuses the same manual Undo popover", async () => {
    const show = vi.fn();
    const previous = HTMLElement.prototype.showPopover;
    HTMLElement.prototype.showPopover = show;
    try {
      const { slot } = await renderTwoAndDismissFirst();
      const undo = await slot.findByRole("status");
      expect(undo.getAttribute("popover")).toBe("manual");
      expect(undo.className).toContain("bottom-[clamp(1rem,anchor(--captain-banner_top");
      expect(undo.className).toContain("100dvh_-_env(safe-area-inset-top");
      expect(show.mock.contexts[0]).toBe(undo);
      fireEvent.click(slot.getByRole("button", { name: "Dismiss" }));
      expect(await slot.findByRole("status")).toBe(undo);
      expect(undo.textContent).toContain("2 items");
      expect(show).toHaveBeenCalledTimes(1);
    } finally {
      HTMLElement.prototype.showPopover = previous;
    }
  });

  test("hides the ask at once and sends nothing until the window passes", async () => {
    const { slot, of, card, expectDismissed } = await renderTwoAndDismissFirst();
    expect((await slot.findByRole("status")).textContent).toContain(
      "Dismissed · Pick the cache backend",
    );
    await waitFor(() => expect(card.textContent).toContain("Logs grow without bound."));
    expect(card.textContent).not.toContain("Builds re-download deps.");
    await advance(DISMISS_UNDO_MS - 100);
    expect(of("dismiss")).toEqual([]);
    expect(slot.queryByRole("status")).not.toBeNull();
    await passWindow();
    await expectDismissed([A1]);
    expect(slot.queryByRole("status")).toBeNull();
    expect(card.textContent).not.toContain("Builds re-download deps.");
  });

  test("Undo brings the ask back, shows it, and sends nothing", async () => {
    const { slot, of, card } = await renderTwoAndDismissFirst();
    clickUndo(await slot.findByRole("status"));
    await waitFor(() => expect(card.textContent).toContain("Builds re-download deps."));
    expect(slot.queryByRole("status")).toBeNull();
    await passWindow();
    await passWindow();
    expect(of("dismiss")).toEqual([]);
  });

  test("a second Dismiss keeps the first's Undo: Undo brings both back (finding 9)", async () => {
    const { slot, of, card } = await renderTwoAndDismissFirst();
    await advance(1_000);
    await waitFor(() => expect(card.textContent).toContain("Trim the logs"));
    clickDismiss(card);
    const undo = await slot.findByRole("status");
    expect(undo.textContent).toContain("Dismissed · 2 items");
    clickUndo(undo);
    const back = await slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(back.textContent).toContain("Pick the cache backend"));
    expect(within(back).getAllByRole("tab")).toHaveLength(2);
    await passWindow();
    expect(of("dismiss")).toEqual([]);
  });

  test("each Dismiss keeps its own window", async () => {
    const { slot, of, card, expectDismissed } = await renderTwoAndDismissFirst();
    await advance(3_000);
    clickDismiss(card);
    await advance(2_100);
    // The first window passed and sent; the second still offers Undo.
    await expectDismissed([A1]);
    const undo = await slot.findByRole("status");
    expect(undo.textContent).toContain("Dismissed · Trim the logs");
    clickUndo(undo);
    await slot.findByText("Logs grow without bound.");
    await passWindow();
    expect(of("dismiss")).toHaveLength(1);
  });

  test.each([
    [
      "a crew row's Dismiss names its interaction's thread and only hides it",
      KINDS["blocked approval"]!,
      { captainId: CAPTAIN, key: "blocked:int_1", threadId: "thr_crew" },
    ],
    [
      "a note's Dismiss sends once the window passes",
      KINDS["result note"]!,
      { captainId: CAPTAIN, key: "note:n2" },
    ],
  ] as const)("%s", async (_name, item, expected) => {
    fakeTimers();
    const { slot, of, expectDismissed } = render([item]);
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    // The last item gone, Undo still shows on the empty banner.
    await slot.findByRole("status");
    expect(of("dismiss")).toEqual([]);
    await passWindow();
    await expectDismissed([expected]);
    expect(of("resolveAsk")).toEqual([]);
  });

  test("navigating away inside the window still sends it, and the item is gone on return (round 2, finding 1)", async () => {
    const first = await renderTwoAndDismissFirst();
    await first.slot.findByRole("status");
    // Another thread: the banner unmounts, the window keeps running.
    first.slot.unmount();
    await passWindow();
    await first.expectDismissed([A1]);
    const back = render([], {}, first.server);
    const again = await back.slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(again.textContent).toContain("Trim the logs"));
    expect(again.textContent).not.toContain("Pick the cache backend");
    expect(back.slot.queryByRole("status")).toBeNull();
  });

  test("coming back inside the window still offers Undo", async () => {
    const first = await renderTwoAndDismissFirst();
    first.slot.unmount();
    const back = render([], {}, first.server);
    const undo = await back.slot.findByRole("status");
    expect(undo.textContent).toContain("Dismissed · Pick the cache backend");
    clickUndo(undo);
    await back.slot.findByText("Builds re-download deps.");
    await passWindow();
    expect(first.of("dismiss")).toEqual([]);
    expect(back.of("dismiss")).toEqual([]);
  });
});

describe("a refused Dismiss (finding 6)", () => {
  test.each([
    [
      "brings the item back with the server's reason, never Dismissed",
      "a1 is snoozed elsewhere",
      false,
      "Couldn't dismiss Pick the cache backend: a1 is snoozed elsewhere",
    ],
    [
      "leaves an ask answered elsewhere gone, with the reason",
      'a1 was already answered "Redis"',
      true,
      'a1 was already answered "Redis"',
    ],
  ] as const)("%s", async (_name, reason, answeredElsewhere, expectedText) => {
    fakeTimers();
    const { slot, answerElsewhere } = render([decision], { "ask:a1": reason });
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    if (answeredElsewhere) answerElsewhere("ask:a1");
    await passWindow();
    await waitFor(() => expect(failedNodes()[0]?.textContent).toContain(expectedText));
    expect(undoNode()).toBeNull();
    if (answeredElsewhere) {
      await waitFor(() => expect(slot.queryByText("Builds re-download deps.")).toBeNull());
    } else {
      await slot.findByText("Builds re-download deps.");
    }
  });

  test("names each refused item with its own reason, grouping a shared one (round 2, finding 8)", async () => {
    fakeTimers();
    const { slot } = render(
      [decision, KINDS["blocked approval"]!, KINDS["answer note"]!, KINDS["result note"]!],
      {
        "ask:a1": 'a1 was already answered "Redis"',
        "blocked:int_1": "blocked:int_1 is no longer pending",
        "note:n1": "the Captain cleared it",
        "note:n2": "the Captain cleared it",
      },
    );
    const card = await slot.findByTestId("captain-needs-you");
    // Dismiss each one in turn, inside one window.
    for (let left = 4; left > 0; left -= 1) {
      fireEvent.click(await within(card).findByRole("button", { name: /^Dismiss$/u }));
      if (left > 1) {
        await waitFor(() =>
          expect(undoNode()?.textContent).toContain(
            5 - left === 1 ? "Dismissed · " : `${5 - left} items`,
          ),
        );
      }
    }
    await passWindow();
    await waitFor(() => expect(failedNodes()).toHaveLength(3));
    expect(
      failedNodes()
        .map((line) => line.textContent)
        .toSorted(),
    ).toEqual([
      "Couldn't dismiss Implement needs you: approval: command execution: blocked:int_1 is no longer pending",
      'Couldn\'t dismiss Pick the cache backend: a1 was already answered "Redis"',
      "Couldn't dismiss Tasks reads use one index, The share button shipped: the Captain cleared it",
    ]);
  });
});
