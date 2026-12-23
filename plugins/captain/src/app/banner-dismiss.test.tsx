// @vitest-environment jsdom
import { act, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { surface } from "@bb-plugins/ui/surface";
import type { AskItem, NoteKind, QueueItem } from "../contract/queue.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, SAMPLE_STEPS, ui: U } = A;
const { banner, overview } = await A.loadCaptainSlots();

afterEach(() => (A.cleanupBannerTest(), vi.restoreAllMocks()));

const NOW = Date.now();
const A1 = { captainId: CAPTAIN, key: "ask:a1" };
const ask = (overrides: Partial<AskItem> = {}): QueueItem =>
  A.makeAsk({ detail: "Builds re-download deps.", since: NOW - 40 * 60_000, ...overrides });
const decision = ask();
const note = (id: string, noteKind: NoteKind, text: string) =>
  A.makeNote({ id, noteKind, text, since: NOW - 5 * 60_000 });
const blocked = (extra: Partial<QueueItem & { kind: "blocked" }> = {}): QueueItem =>
  A.makeBlocked({ since: NOW, ...extra });

/** One item of each kind that waits on the user, by name. */
const KINDS = {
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
  blocker: note("n3", "blocker", "Dev Mac is offline"),
} satisfies Record<string, QueueItem>;

const LOGS = ask({
  id: "a2",
  askKind: "improve",
  text: "Trim the logs",
  detail: "Logs grow without bound.",
});

type Read = "asks" | "crew" | "notes";
const readOf = ({ kind }: QueueItem): Read =>
  kind === "ask" ? "asks" : kind === "note" ? "notes" : "crew";

/**
 * The banner over a fake server that holds `items` in their reads. A Dismiss takes its item off
 * the server, unless `refuse` names it: that throws the reason instead. Pass the `server` of an
 * earlier render to come back to it.
 */
async function render(
  items: QueueItem[],
  o: { refuse?: Record<string, string>; server?: QueueItem[]; gate?: Promise<void> } = {},
) {
  const server = o.server ?? [...items];
  const read = (name: Read) => () => server.filter((item) => readOf(item) === name);
  const { slot, inputsOf } = A.renderCaptainBanner(banner, {
    asks: read("asks"),
    crew: read("crew"),
    notes: read("notes"),
    rpc: {
      dismiss: async ({ key }: { key: string }) => {
        await o.gate;
        const reason = o.refuse?.[key];
        if (reason !== undefined) throw new Error(reason);
        remove(key);
        return { dismissedAt: NOW };
      },
    },
  });
  const remove = (key: string) => {
    const at = server.findIndex((item) => item.key === key);
    if (at !== -1) server.splice(at, 1);
  };
  const card = await U.findId(slot, "captain-needs-you");
  return { slot, card, inputsOf, server, remove };
}
type View = Awaited<ReturnType<typeof render>>;

/** Opens an item unless it is open already. */
const openItem = (key: string) => {
  if (U.openKey() !== key) U.toggleRow(key);
};
/** Dismisses an item the way its kind offers it: a blocker's Got it, else a line of the clock's menu. */
function dismiss(item: QueueItem) {
  openItem(item.key);
  if (item.kind === "note") U.clickBtn(U.row(item.key), "Got it");
  else U.pickLater(U.row(item.key), /^Dismiss/u);
}
const rows = () =>
  [...document.querySelectorAll("[data-captain-item]")].map((row) =>
    U.attr(row, "data-captain-item"),
  );
const refusals = () =>
  [...document.querySelectorAll("[data-captain-dismiss-failed]")].map((line) => line.textContent);
const sent = (view: View, expected: unknown[]) => U.rpcInputs(view.inputsOf, "dismiss", expected);

const PRESSED = `${surface.bannerHover} active:text-foreground active:opacity-75 active:duration-0 motion-reduce:transition-none`;

describe("every item that waits on the user can be dismissed", () => {
  test.each(Object.entries(KINDS))("%s", async (_name, item) => {
    const view = await render([item]);
    // A lone change opens once its review is read.
    await waitFor(() => expect(U.openKey()).toBe(item.key));
    const control = U.btn(U.row(item.key), item.kind === "note" ? "Got it" : "Remind me later");
    // It answers a press at once, and its icon never animates.
    U.tokens(control, PRESSED);
    expect(control.querySelector("[data-icon]")!.className).not.toContain("animate-");
    dismiss(item);
    // It names the paused thread, and only takes the item off the banner: it answers nothing.
    await sent(view, [
      {
        captainId: CAPTAIN,
        key: item.key,
        ...(item.kind === "blocked" && { threadId: item.threadId }),
      },
    ]);
    await waitFor(() => expect(rows()).toEqual([]));
    for (const method of ["resolveAsk", "defer"]) expect(view.inputsOf(method)).toEqual([]);
  });
});

test("a menu's Dismiss is a menu line of its own, after the times", async () => {
  await render([decision]);
  U.openTrigger(U.btn(U.row(decision.key), "Remind me later"));
  const lines = [...document.querySelectorAll('[role="menuitem"]')];
  expect(lines.at(-1)?.textContent).toBe("Dismiss");
  expect(lines.length).toBeGreaterThan(4);
});

describe("Immediate dismissal", () => {
  test("the row goes at once, while the server is still being told", async () => {
    const gate = A.deferred();
    const view = await render([decision, LOGS], { gate: gate.promise });
    dismiss(decision);
    await sent(view, [A1]);
    expect(rows()).toEqual([LOGS.key]);
    expect(refusals()).toEqual([]);
    await act(async () => gate.resolve());
    await U.settle();
    expect(rows()).toEqual([LOGS.key]);
  });

  test("Overview hides an in-flight dismissal in both views", async () => {
    const gate = A.deferred<{ dismissedAt: number }>();
    await render([decision]);
    const tab = A.renderCaptainOverview(overview, {
      rpc: A.buildBannerRpc({ asks: [decision], rpc: { dismiss: () => gate.promise } }),
    });
    await U.clickFound(tab, /Pick the cache backend/u);
    expect(rows()).toEqual([decision.key]);
    await U.clickFound(await U.findId(tab, "captain-overview"), "Dismiss");
    await U.expectRpc(tab, "dismiss", [A1]);
    expect(rows()).toEqual([]);
    gate.resolve({ dismissedAt: NOW });
  });

  test("navigating away still sends it, and the item is gone on return (round 2, finding 1)", async () => {
    const first = await render([decision, LOGS]);
    dismiss(decision);
    first.slot.unmount();
    await sent(first, [A1]);
    const back = await render([], { server: first.server });
    expect(rows()).toEqual([LOGS.key]);
    U.noText(back.card, "Pick the cache backend");
    expect(refusals()).toEqual([]);
  });
});

describe("a refused Dismiss (finding 6)", () => {
  test("brings the item back in its place with the server's reason", async () => {
    const gate = A.deferred();
    const view = await render([decision, LOGS], {
      refuse: { "ask:a1": "a1 is snoozed elsewhere" },
      gate: gate.promise,
    });
    dismiss(decision);
    await waitFor(() => expect(rows()).toEqual([LOGS.key]));
    gate.resolve();
    await waitFor(() =>
      expect(refusals()).toEqual([
        "Couldn't dismiss Pick the cache backend: a1 is snoozed elsewhere",
      ]),
    );
    expect(rows()).toEqual([decision.key, LOGS.key]);
    U.hasText(view.card, "Pick the cache backend");
  });

  test("leaves a question answered elsewhere gone, with the reason", async () => {
    const gate = A.deferred();
    const view = await render([decision, LOGS], {
      refuse: { "ask:a1": 'a1 was already answered "Redis"' },
      gate: gate.promise,
    });
    dismiss(decision);
    view.remove("ask:a1");
    gate.resolve();
    await waitFor(() =>
      expect(refusals()).toEqual([
        'Couldn\'t dismiss Pick the cache backend: a1 was already answered "Redis"',
      ]),
    );
    await waitFor(() => expect(rows()).toEqual([LOGS.key]));
  });

  test("a later dismissal keeps the previous refusal visible", async () => {
    const view = await render([decision, LOGS], { refuse: { "ask:a1": "First refusal" } });
    dismiss(decision);
    await waitFor(() => expect(refusals()).toHaveLength(1));
    dismiss(LOGS);
    await sent(view, [A1, { captainId: CAPTAIN, key: LOGS.key }]);
    await waitFor(() => expect(rows()).toEqual([decision.key]));
    expect(refusals()).toEqual(["Couldn't dismiss Pick the cache backend: First refusal"]);
  });

  test("names each refused item with its own reason, grouping a shared one (round 2, finding 8)", async () => {
    const gate = A.deferred();
    const expo = note("n4", "blocker", "Expo is signed out");
    const items = [decision, KINDS["blocked approval"], KINDS.blocker, expo];
    await render(items, {
      refuse: {
        "ask:a1": 'a1 was already answered "Redis"',
        "blocked:int_1": "blocked:int_1 is no longer pending",
        "note:n3": "the Captain cleared it",
        "note:n4": "the Captain cleared it",
      },
      gate: gate.promise,
    });
    for (const item of items) dismiss(item);
    expect(rows()).toEqual([]);
    gate.resolve();
    await waitFor(() => expect(refusals()).toHaveLength(3));
    expect(refusals().toSorted()).toEqual([
      "Couldn't dismiss Dev Mac is offline, Expo is signed out: the Captain cleared it",
      "Couldn't dismiss Implement needs you: approval: command execution: blocked:int_1 is no longer pending",
      'Couldn\'t dismiss Pick the cache backend: a1 was already answered "Redis"',
    ]);
  });
});

test.each([1, 2])("retry after %i refusals", async (count) => {
  const refuse: Record<string, string> = { "ask:a1": "Unavailable" };
  const { server, inputsOf } = await render([decision], { refuse });
  for (let i = 0; i < count; i++) {
    dismiss(decision);
    await waitFor(() => expect(inputsOf("dismiss")).toHaveLength(i + 1));
    await waitFor(() => expect(rows()).toEqual([decision.key]));
    await waitFor(() =>
      expect(refusals()).toEqual(["Couldn't dismiss Pick the cache backend: Unavailable"]),
    );
  }
  delete refuse["ask:a1"];
  dismiss(decision);
  await waitFor(() => expect(server).toEqual([]));
  await waitFor(() => expect(rows()).toEqual([]));
  expect(refusals()).toEqual([]);
});

test("retry clears only its own refusal when two asks have the same label", async () => {
  const refuse: Record<string, string> = { "ask:a1": "Unavailable", "ask:a2": "Busy" };
  const twin = ask({ id: "a2", detail: "Second request." });
  const view = await render([decision, twin], { refuse });
  dismiss(decision);
  await waitFor(() => expect(refusals()).toHaveLength(1));
  dismiss(twin);
  await waitFor(() => expect(refusals()).toHaveLength(2));
  await waitFor(() => expect(rows()).toEqual([decision.key, twin.key]));
  delete refuse["ask:a1"];
  dismiss(decision);
  await waitFor(() => expect(view.server.map((item) => item.key)).toEqual(["ask:a2"]));
  expect(view.inputsOf("dismiss")).toEqual([A1, { captainId: CAPTAIN, key: "ask:a2" }, A1]);
  expect(refusals()).toEqual(["Couldn't dismiss Pick the cache backend: Busy"]);
});
