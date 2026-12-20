// @vitest-environment jsdom
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { surface } from "@bb-plugins/ui/surface";
import { type AskItem, type NoteKind, type QueueItem } from "../contract/queue.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, SAMPLE_STEPS, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();

afterEach(() => {
  A.cleanupBannerTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOW = Date.now();
const A1 = { captainId: CAPTAIN, key: "ask:a1" };
const ask = (overrides: Partial<AskItem> = {}): QueueItem =>
  A.makeAsk({ detail: "Builds re-download deps.", since: NOW - 40 * 60_000, ...overrides });
const decision = ask();
const note = (id: string, noteKind: NoteKind, text: string) =>
  A.makeNote({ id, noteKind, text, since: NOW - 5 * 60_000 });
const blocked = (extra: Partial<QueueItem & { kind: "blocked" }> = {}): QueueItem =>
  A.makeBlocked({ since: NOW, ...extra });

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
  health: A.makeHealth({ since: NOW }),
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
  gate?: Promise<void>,
) {
  const server = shared ?? {
    asks: items.filter((each) => each.kind === "ask"),
    crew: items.filter((each) => each.kind === "blocked" || each.kind === "health"),
    notes: items.filter((each) => each.kind === "note"),
  };
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: () => [...server.asks],
    crew: () => [...server.crew],
    notes: () => [...server.notes],
    rpc: {
      dismiss: async ({ key }: { key: string }) => {
        if (gate) await gate;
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
  const expectDismissed = (expected: unknown[]) => U.rpcInputs(inputsOf, "dismiss", expected);
  return { slot, of: inputsOf, answerElsewhere, server, expectDismissed };
}

const clickDismiss = (root: HTMLElement) => U.clickBtn(root, "Dismiss");
const failedNodes = () => [...document.querySelectorAll("[data-captain-dismiss-failed]")];

async function renderTwoAndDismissFirst() {
  const rendered = render(TWO_ASKS);
  const card = await U.findId(rendered.slot, "captain-needs-you");
  await waitFor(() => U.hasText(card, "Pick the cache backend"));
  clickDismiss(card);
  return { ...rendered, card };
}

describe("every banner item has Dismiss", () => {
  test.each(Object.entries(KINDS))("%s", async (_name, item) => {
    const card = await U.findId(render([item]).slot, "captain-needs-you");
    const dismiss = await U.findBtn(card, "Dismiss");
    // The note footer's look: one shared text action with lighten-on-hover, immediate press states, and no icon glimmer.
    expect(dismiss.hasAttribute("data-captain-dismiss")).toBe(true);
    U.tokens(
      dismiss,
      `${surface.bannerHover} hover:text-foreground active:text-foreground active:opacity-75 active:duration-0 motion-reduce:transition-none text-muted-foreground`,
    );
    expect(dismiss.querySelector("[data-icon]")?.className ?? "").not.toContain("animate-");
    expect(dismiss.closest("[data-captain-answer-row], [data-captain-step-nav]")).not.toBeNull();
  });
});

describe("Immediate dismissal", () => {
  test("sends on press and advances without a popover", async () => {
    const { card, expectDismissed } = await renderTwoAndDismissFirst();
    U.hasText(card, "Trim the logs");
    expect(U.undoNode()).toBeNull();
    await expectDismissed([A1]);
  });
  test("Overview hides an in-flight dismissal in both views", async () => {
    const gate = A.deferred<{ dismissedAt: number }>();
    const { slot } = render([decision]);
    await U.findId(slot, "captain-needs-you");
    const tab = A.renderCaptainOverview(overview, {
      rpc: A.buildBannerRpc({ asks: [decision], rpc: { dismiss: () => gate.promise } }),
    });
    await U.clickFound(tab, /Pick the cache backend/u);
    await U.clickFound(await U.findId(tab, "captain-overview"), "Dismiss");
    await U.expectRpc(tab, "dismiss", [A1]);
    expect(U.undoNode()).toBeNull();
    expect(slot.queryByText("Builds re-download deps.")).toBeNull();
    gate.resolve({ dismissedAt: NOW });
  });
  test.each([
    [
      "a health row sends immediately",
      KINDS.health!,
      { captainId: CAPTAIN, key: KINDS.health!.key },
    ],
    [
      "a crew row's Dismiss names its interaction's thread and only hides it",
      KINDS["blocked approval"]!,
      { captainId: CAPTAIN, key: "blocked:int_1", threadId: "thr_crew" },
    ],
    [
      "a note's Dismiss sends immediately",
      KINDS["result note"]!,
      { captainId: CAPTAIN, key: "note:n2" },
    ],
  ] as const)("%s", async (_name, item, expected) => {
    const { slot, of, expectDismissed } = render([item]);
    await U.clickFound(slot, "Dismiss");
    expect(U.undoNode()).toBeNull();
    await expectDismissed([expected]);
    expect(of("resolveAsk")).toEqual([]);
  });

  test("navigating away still sends it, and the item is gone on return (round 2, finding 1)", async () => {
    const first = await renderTwoAndDismissFirst();
    first.slot.unmount();
    await first.expectDismissed([A1]);
    const back = render([], {}, first.server);
    const again = await U.findId(back.slot, "captain-needs-you");
    await waitFor(() => U.hasText(again, "Trim the logs"));
    U.noText(again, "Pick the cache backend");
    expect(back.slot.queryByRole("status")).toBeNull();
  });
});

describe("a refused Dismiss (finding 6)", () => {
  test("a later dismissal keeps the previous refusal visible", async () => {
    const { slot } = render(TWO_ASKS, { "ask:a1": "First refusal" });
    await U.clickFound(slot, "Dismiss");
    await waitFor(() => expect(failedNodes()[0]?.textContent).toContain("First refusal"));
    const card = await U.findId(slot, "captain-needs-you");
    U.hasText(card, "Trim the logs");
    clickDismiss(card);
    expect(failedNodes()[0]?.textContent).toContain("First refusal");
  });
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
    const gate = A.deferred();
    const { slot, answerElsewhere } = render(
      [decision],
      { "ask:a1": reason },
      undefined,
      gate.promise,
    );
    await U.clickFound(slot, "Dismiss");
    if (answeredElsewhere) answerElsewhere("ask:a1");
    gate.resolve();
    await waitFor(() => expect(failedNodes()[0]?.textContent).toContain(expectedText));
    expect(U.undoNode()).toBeNull();
    if (answeredElsewhere) {
      await waitFor(() => expect(slot.queryByText("Builds re-download deps.")).toBeNull());
    } else {
      await slot.findByText("Builds re-download deps.");
    }
  });

  test("names each refused item with its own reason, grouping a shared one (round 2, finding 8)", async () => {
    const gate = A.deferred();
    const { slot } = render(
      [decision, KINDS["blocked approval"]!, KINDS["answer note"]!, KINDS["result note"]!],
      {
        "ask:a1": 'a1 was already answered "Redis"',
        "blocked:int_1": "blocked:int_1 is no longer pending",
        "note:n1": "the Captain cleared it",
        "note:n2": "the Captain cleared it",
      },
      undefined,
      gate.promise,
    );
    const card = await U.findId(slot, "captain-needs-you");
    for (let i = 0; i < 4; i++) await U.clickFound(card, /^Dismiss$/u);
    gate.resolve();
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
test.each([1, 2])("retry after %i refusals", async (count) => {
  const failures: Record<string, string> = { "ask:a1": "Unavailable" };
  const { slot, server, of } = render([decision], failures);
  for (let i = 0; i < count; i++) {
    await U.clickFound(slot, "Dismiss");
    await waitFor(() => expect(of("dismiss")).toHaveLength(i + 1));
    await slot.findByText("Builds re-download deps.");
    await waitFor(() =>
      expect(failedNodes().map((n) => n.textContent)).toEqual([
        "Couldn't dismiss Pick the cache backend: Unavailable",
      ]),
    );
  }
  delete failures["ask:a1"];
  await U.clickFound(slot, "Dismiss");
  await waitFor(() => expect(server.asks).toHaveLength(0));
  await waitFor(() => expect(slot.queryByText("Builds re-download deps.")).toBeNull());
  await waitFor(() => expect(failedNodes().map((n) => n.textContent)).toEqual([]));
});

test("retry clears only its own refusal when two asks have the same label", async () => {
  const failures: Record<string, string> = { "ask:a1": "Unavailable", "ask:a2": "Busy" };
  const { slot, server, of } = render(
    [decision, ask({ id: "a2", detail: "Second request." })],
    failures,
  );
  await slot.findByText("Builds re-download deps.");
  await U.clickFound(slot, "Dismiss");
  await waitFor(() => expect(failedNodes()[0]?.textContent).toContain("Unavailable"));
  await slot.findByText("Second request.");
  await U.clickFound(slot, "Dismiss");
  await waitFor(() => expect(failedNodes()).toHaveLength(2));
  await slot.findByText("Builds re-download deps.");
  delete failures["ask:a1"];
  await U.clickFound(slot, "Dismiss");
  await waitFor(() => expect(server.asks.map((item) => item.key)).toEqual(["ask:a2"]));
  expect(of("dismiss")).toEqual([A1, { captainId: CAPTAIN, key: "ask:a2" }, A1]);
  expect(failedNodes().map((n) => n.textContent)).toEqual([
    "Couldn't dismiss Pick the cache backend: Busy",
  ]);
});
