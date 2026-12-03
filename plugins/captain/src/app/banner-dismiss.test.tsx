// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  DISMISS_UNDO_MS,
  noteExpiresAt,
  type NoteItem,
  type NoteKind,
  type QueueItem,
} from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const banner = app.composerCustomizations.find((each) => each.id === "needs-you")!.banners![0]!;

Element.prototype.scrollIntoView ??= () => undefined;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const CAPTAIN = "thr_captain";
const NOW = Date.now();

const decision: QueueItem = {
  kind: "ask",
  key: "ask:a1",
  id: "a1",
  askKind: "decision",
  text: "Pick the cache backend",
  detail: "Builds re-download deps.",
  options: ["Redis", "SQLite"],
  task: "PLUG-8",
  since: NOW - 40 * 60_000,
  answer: null,
  snoozedUntil: null,
  skipOrder: null,
};

function note(id: string, kind: NoteKind, text: string): NoteItem {
  const since = NOW - 5 * 60_000;
  return {
    kind: "note",
    key: `note:${id}`,
    id,
    noteKind: kind,
    text,
    detail: "",
    task: null,
    since,
    messageSeq: null,
    captainProjectId: "proj_cap",
    seenAt: null,
    expiresAt: noteExpiresAt(kind, since, null),
    snoozedUntil: null,
    skipOrder: null,
  };
}

const blocked = (extra: Partial<QueueItem & { kind: "blocked" }> = {}): QueueItem => ({
  kind: "blocked",
  key: "blocked:int_1",
  threadId: "thr_crew",
  title: "approval: command execution",
  interactionKind: "approval",
  task: "PLUG-19",
  role: "Implement",
  since: NOW,
  snoozedUntil: null,
  skipOrder: null,
  ...extra,
});

/** One item of each kind the banner shows, by name. */
const KINDS: Record<string, { item: QueueItem; read: "asks" | "crew" | "notes" }> = {
  decision: { item: decision, read: "asks" },
  improve: { item: { ...decision, askKind: "improve" }, read: "asks" },
  access: {
    item: {
      ...decision,
      askKind: "access",
      options: ["Done", "Can't now"],
      link: { url: "https://linear.app/login", label: "Sign in to Linear", bbBrowser: false },
    },
    read: "asks",
  },
  ship: {
    item: {
      ...decision,
      askKind: "ship",
      text: "Ship PLUG-8: Render PR images",
      options: ["Ship", "Hold"],
      head: "a".repeat(40),
      verdict: "passed",
    },
    read: "asks",
  },
  plan: {
    item: {
      ...decision,
      askKind: "plan",
      text: "Approve the cache plan",
      detail: "# Plan\n\n1. Add Redis.",
      options: ["Approve", "Request changes", "Hold"],
    },
    read: "asks",
  },
  steps: {
    item: {
      ...decision,
      askKind: "access",
      text: "Set up the Convex project",
      options: [],
      steps: [
        { title: "Create a project named game-studio", action: { kind: "confirm" } },
        { title: "Pick the region", action: { kind: "choice", options: ["EU", "US"] } },
      ],
    },
    read: "asks",
  },
  "blocked approval": { item: blocked(), read: "crew" },
  "blocked secret": {
    item: blocked({
      interactionKind: "plugin",
      title: "secrets request: UNITY_TOKEN",
      secret: { names: ["UNITY_TOKEN"], purpose: "Build the game" },
    }),
    read: "crew",
  },
  "blocked sudo": {
    item: blocked({
      title: "sudo request",
      interactionKind: "plugin",
      sudo: { command: "pacman -S ffmpeg", host: "Dev PC", purpose: null },
    }),
    read: "crew",
  },
  "blocked plan": { item: blocked({ plan: "# Plan\n\nShip it." }), read: "crew" },
  health: {
    item: {
      kind: "health",
      key: `health:${CAPTAIN}:7000`,
      title: "Captain thread errored",
      detail: null,
      task: null,
      since: NOW,
      action: { kind: "retry-thread", threadId: CAPTAIN },
      snoozedUntil: null,
      skipOrder: null,
    },
    read: "crew",
  },
  "answer note": { item: note("n1", "answer", "Tasks reads use one index"), read: "notes" },
  "result note": { item: note("n2", "result", "The share button shipped"), read: "notes" },
  "blocker note": { item: note("n3", "blocker", "Dev Mac is offline"), read: "notes" },
};

/**
 * The banner over a fake server holding `items` in their reads; a Dismiss
 * takes its item off the server unless `refuse` names it, which throws that
 * reason instead. Pass the `server` of an earlier render to come back to it.
 */
function render(
  items: { item: QueueItem; read: "asks" | "crew" | "notes" }[],
  refuse: Record<string, string> = {},
  shared?: Record<"asks" | "crew" | "notes", QueueItem[]>,
) {
  const server = shared ?? {
    asks: items.filter((each) => each.read === "asks").map((each) => each.item),
    crew: items.filter((each) => each.read === "crew").map((each) => each.item),
    notes: items.filter((each) => each.read === "notes").map((each) => each.item),
  };
  const take = (key: string) => {
    const reason = refuse[key];
    if (reason !== undefined) throw new Error(reason);
    for (const read of ["asks", "crew", "notes"] as const) {
      server[read] = server[read].filter((each) => each.key !== key);
    }
  };
  const tasks = {
    tasks: [],
    total: 0,
    truncated: false,
    crewError: null,
    unavailable: [],
    owners: "ready" as const,
  };
  const slot = renderSlot(banner as never, {} as never, {
    experimental_rpcContract: captainContract,
    composer: { scope: { kind: "thread", threadId: CAPTAIN } },
    experimental_panel: { openTab: () => true },
    rpc: {
      captains: () => ({ ids: [CAPTAIN] }),
      asks: () => ({ items: [...server.asks] }),
      crew: () => ({ items: [...server.crew] }),
      notes: () => ({ items: [...server.notes] }),
      activeTasks: () => tasks,
      shipReview: () => ({ summary: null, unavailableReason: "none" }),
      seeNote: () => ({ seenAt: NOW }),
      dismiss: ({ key }: { key: string }) => {
        take(key);
        return { dismissedAt: NOW };
      },
      dismissNote: ({ noteId }: { noteId: string }) => {
        take(`note:${noteId}`);
        return { dismissedAt: NOW };
      },
    } as never,
  });
  const of = (method: string) =>
    slot.inspection.rpcCalls.filter((call) => call.method === method).map((call) => call.input);
  /** Answer it elsewhere: the server's reads no longer hold it. */
  const answerElsewhere = (key: string) => {
    server.asks = server.asks.filter((each) => each.key !== key);
  };
  return { slot, of, answerElsewhere, server };
}

/** Let the Undo window pass for every Dismiss made so far. */
const passWindow = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(DISMISS_UNDO_MS + 10);
  });

const fakeTimers = () =>
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });

const improve: QueueItem = {
  ...decision,
  key: "ask:a2",
  id: "a2",
  askKind: "improve",
  text: "Trim the logs",
  detail: "Logs grow without bound.",
};

describe("every banner item has Dismiss", () => {
  test.each(Object.entries(KINDS))("%s", async (_name, entry) => {
    const { slot } = render([entry]);
    const card = await slot.findByTestId("captain-needs-you");
    const dismiss = await within(card).findByRole("button", { name: "Dismiss" });
    // The note footer's look: one shared text action with the press states.
    expect(dismiss.hasAttribute("data-captain-dismiss")).toBe(true);
    expect(dismiss.className).toContain("active:opacity-75");
    expect(dismiss.className).toContain("text-muted-foreground");
    expect(dismiss.closest("[data-captain-answer-row], [data-captain-step-nav]")).not.toBeNull();
  });
});

describe("Dismiss holds for the Undo window, then sends once", () => {
  test("hides the ask at once and sends nothing until the window passes", async () => {
    fakeTimers();
    const { slot, of } = render([KINDS["decision"]!, { item: improve, read: "asks" }]);
    const card = await slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    const undo = await slot.findByRole("status");
    expect(undo.textContent).toContain("Dismissed · Pick the cache backend");
    await waitFor(() => expect(card.textContent).toContain("Logs grow without bound."));
    expect(card.textContent).not.toContain("Builds re-download deps.");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DISMISS_UNDO_MS - 100);
    });
    expect(of("dismiss")).toEqual([]);
    expect(slot.queryByRole("status")).not.toBeNull();
    await passWindow();
    await waitFor(() => expect(of("dismiss")).toEqual([{ captainId: CAPTAIN, key: "ask:a1" }]));
    expect(slot.queryByRole("status")).toBeNull();
    expect(card.textContent).not.toContain("Builds re-download deps.");
  });

  test("Undo brings the ask back, shows it, and sends nothing", async () => {
    fakeTimers();
    const { slot, of } = render([KINDS["decision"]!, { item: improve, read: "asks" }]);
    const card = await slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    fireEvent.click(within(await slot.findByRole("status")).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(card.textContent).toContain("Builds re-download deps."));
    expect(slot.queryByRole("status")).toBeNull();
    await passWindow();
    await passWindow();
    expect(of("dismiss")).toEqual([]);
  });

  test("a second Dismiss keeps the first's Undo: Undo brings both back (finding 9)", async () => {
    fakeTimers();
    const { slot, of } = render([KINDS["decision"]!, { item: improve, read: "asks" }]);
    const card = await slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await waitFor(() => expect(card.textContent).toContain("Trim the logs"));
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    const undo = await slot.findByRole("status");
    expect(undo.textContent).toContain("Dismissed · 2 items");
    fireEvent.click(within(undo).getByRole("button", { name: "Undo" }));
    const back = await slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(back.textContent).toContain("Pick the cache backend"));
    expect(within(back).getAllByRole("tab")).toHaveLength(2);
    await passWindow();
    expect(of("dismiss")).toEqual([]);
  });

  test("each Dismiss keeps its own window", async () => {
    fakeTimers();
    const { slot, of } = render([KINDS["decision"]!, { item: improve, read: "asks" }]);
    const card = await slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100);
    });
    // The first window passed and sent; the second still offers Undo.
    await waitFor(() => expect(of("dismiss")).toEqual([{ captainId: CAPTAIN, key: "ask:a1" }]));
    const undo = await slot.findByRole("status");
    expect(undo.textContent).toContain("Dismissed · Trim the logs");
    fireEvent.click(within(undo).getByRole("button", { name: "Undo" }));
    await slot.findByText("Logs grow without bound.");
    await passWindow();
    expect(of("dismiss")).toHaveLength(1);
  });

  test("a crew row's Dismiss names its interaction's thread and only hides it", async () => {
    fakeTimers();
    const { slot, of } = render([KINDS["blocked approval"]!]);
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    // The last item gone, Undo still shows on the empty banner.
    await slot.findByRole("status");
    await passWindow();
    await waitFor(() =>
      expect(of("dismiss")).toEqual([
        { captainId: CAPTAIN, key: "blocked:int_1", threadId: "thr_crew" },
      ]),
    );
    expect(of("resolveAsk")).toEqual([]);
  });

  test("a note's Dismiss keeps its own RPC, sent once the window passes", async () => {
    fakeTimers();
    const { slot, of } = render([KINDS["result note"]!]);
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    await slot.findByRole("status");
    expect(of("dismissNote")).toEqual([]);
    await passWindow();
    await waitFor(() => expect(of("dismissNote")).toEqual([{ captainId: CAPTAIN, noteId: "n2" }]));
  });

  test("navigating away inside the window still sends it, and the item is gone on return (round 2, finding 1)", async () => {
    fakeTimers();
    const first = render([KINDS["decision"]!, { item: improve, read: "asks" }]);
    const card = await first.slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    await first.slot.findByRole("status");
    // Another thread: the banner unmounts, the window keeps running.
    first.slot.unmount();
    await passWindow();
    await waitFor(() =>
      expect(first.of("dismiss")).toEqual([{ captainId: CAPTAIN, key: "ask:a1" }]),
    );
    const back = render([], {}, first.server);
    const again = await back.slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(again.textContent).toContain("Trim the logs"));
    expect(again.textContent).not.toContain("Pick the cache backend");
    expect(back.slot.queryByRole("status")).toBeNull();
  });

  test("coming back inside the window still offers Undo", async () => {
    fakeTimers();
    const first = render([KINDS["decision"]!, { item: improve, read: "asks" }]);
    const card = await first.slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    first.slot.unmount();
    const back = render([], {}, first.server);
    const undo = await back.slot.findByRole("status");
    expect(undo.textContent).toContain("Dismissed · Pick the cache backend");
    fireEvent.click(within(undo).getByRole("button", { name: "Undo" }));
    await back.slot.findByText("Builds re-download deps.");
    await passWindow();
    expect(first.of("dismiss")).toEqual([]);
    expect(back.of("dismiss")).toEqual([]);
  });
});

describe("a refused Dismiss (finding 6)", () => {
  test("brings the item back with the server's reason, never Dismissed", async () => {
    fakeTimers();
    const { slot } = render([KINDS["decision"]!], { "ask:a1": "a1 is snoozed elsewhere" });
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    await passWindow();
    const failed = await waitFor(() => {
      const line = document.querySelector("[data-captain-dismiss-failed]");
      if (line === null) throw new Error("no failure line");
      return line;
    });
    expect(failed.textContent).toContain(
      "Couldn't dismiss Pick the cache backend: a1 is snoozed elsewhere",
    );
    expect(document.querySelector("[data-captain-undo]")).toBeNull();
    await slot.findByText("Builds re-download deps.");
  });

  test("leaves an ask answered elsewhere gone, with the reason", async () => {
    fakeTimers();
    const { slot, answerElsewhere } = render([KINDS["decision"]!], {
      "ask:a1": 'a1 was already answered "Redis"',
    });
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    answerElsewhere("ask:a1");
    await passWindow();
    await waitFor(() =>
      expect(document.querySelector("[data-captain-dismiss-failed]")?.textContent).toContain(
        'a1 was already answered "Redis"',
      ),
    );
    await waitFor(() => expect(slot.queryByText("Builds re-download deps.")).toBeNull());
    expect(document.querySelector("[data-captain-undo]")).toBeNull();
  });

  test("names each refused item with its own reason, grouping a shared one (round 2, finding 8)", async () => {
    fakeTimers();
    const { slot } = render(
      [
        KINDS["decision"]!,
        KINDS["blocked approval"]!,
        KINDS["answer note"]!,
        KINDS["result note"]!,
      ],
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
          expect(document.querySelector("[data-captain-undo]")?.textContent).toContain(
            `${5 - left === 1 ? "Dismissed · " : `${5 - left} items`}`,
          ),
        );
      }
    }
    await passWindow();
    await waitFor(() =>
      expect(document.querySelectorAll("[data-captain-dismiss-failed]")).toHaveLength(3),
    );
    const lines = [...document.querySelectorAll("[data-captain-dismiss-failed]")].map(
      (line) => line.textContent,
    );
    expect(lines).toHaveLength(3);
    expect(lines.toSorted()).toEqual([
      "Couldn't dismiss Implement needs you: approval: command execution: blocked:int_1 is no longer pending",
      'Couldn\'t dismiss Pick the cache backend: a1 was already answered "Redis"',
      "Couldn't dismiss Tasks reads use one index, The share button shipped: the Captain cleared it",
    ]);
  });
});
