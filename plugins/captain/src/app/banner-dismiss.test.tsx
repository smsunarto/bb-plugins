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
  rev: "0123456789abcdef",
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

/** The banner over a fake server holding `items` in their reads; Dismiss and Undo move them. */
function render(items: { item: QueueItem; read: "asks" | "crew" | "notes" }[]) {
  const server = {
    asks: items.filter((each) => each.read === "asks").map((each) => each.item),
    crew: items.filter((each) => each.read === "crew").map((each) => each.item),
    notes: items.filter((each) => each.read === "notes").map((each) => each.item),
  };
  const taken = new Map<string, { read: keyof typeof server; item: QueueItem }>();
  const take = (key: string) => {
    for (const read of ["asks", "crew", "notes"] as const) {
      const at = server[read].findIndex((each) => each.key === key);
      if (at !== -1) taken.set(key, { read, item: server[read].splice(at, 1)[0]! });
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
      undismiss: ({ key }: { key: string }) => {
        const back = taken.get(key);
        if (back !== undefined) server[back.read].push(back.item);
        taken.delete(key);
        return { restored: true };
      },
    } as never,
  });
  const of = (method: string) =>
    slot.inspection.rpcCalls.filter((call) => call.method === method).map((call) => call.input);
  return { slot, of };
}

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

describe("Dismiss and Undo", () => {
  test("Dismiss takes the ask off, Undo puts it back and shows it", async () => {
    const improve = {
      ...decision,
      key: "ask:a2",
      id: "a2",
      askKind: "improve" as const,
      text: "Trim the logs",
      detail: "Logs grow without bound.",
    };
    const { slot, of } = render([KINDS["decision"]!, { item: improve, read: "asks" }]);
    const card = await slot.findByTestId("captain-needs-you");
    await waitFor(() => expect(card.textContent).toContain("Pick the cache backend"));
    fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(of("dismiss")).toEqual([{ captainId: CAPTAIN, key: "ask:a1" }]));
    const undo = await slot.findByRole("status");
    expect(undo.textContent).toContain("Dismissed · Pick the cache backend");
    await waitFor(() => expect(card.textContent).toContain("Logs grow without bound."));
    expect(card.textContent).not.toContain("Builds re-download deps.");

    fireEvent.click(within(undo).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(of("undismiss")).toEqual([{ captainId: CAPTAIN, key: "ask:a1" }]));
    await waitFor(() => expect(card.textContent).toContain("Builds re-download deps."));
    expect(slot.queryByRole("status")).toBeNull();
  });

  test("a crew row's Dismiss sends its rev and only hides it", async () => {
    const { slot, of } = render([KINDS["blocked approval"]!]);
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(of("dismiss")).toEqual([
        { captainId: CAPTAIN, key: "blocked:int_1", rev: "0123456789abcdef" },
      ]),
    );
    expect(of("resolveAsk")).toEqual([]);
    // The last item gone, Undo still shows on the empty banner.
    const undo = await slot.findByRole("status");
    fireEvent.click(within(undo).getByRole("button", { name: "Undo" }));
    await slot.findByRole("button", { name: "Open thread" });
  });

  test("a note's Dismiss keeps its own RPC, and Undo restores it", async () => {
    const { slot, of } = render([KINDS["result note"]!]);
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(of("dismissNote")).toEqual([{ captainId: CAPTAIN, noteId: "n2" }]));
    fireEvent.click(within(await slot.findByRole("status")).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(of("undismiss")).toEqual([{ captainId: CAPTAIN, key: "note:n2" }]));
    await slot.findByText("The share button shipped");
  });

  test("Undo lasts a few seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const { slot } = render([KINDS["decision"]!]);
    fireEvent.click(await slot.findByRole("button", { name: "Dismiss" }));
    await slot.findByRole("status");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DISMISS_UNDO_MS - 100);
    });
    expect(slot.queryByRole("status")).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(slot.queryByRole("status")).toBeNull();
  });
});
