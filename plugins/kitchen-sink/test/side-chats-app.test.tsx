import { afterEach, expect, test, vi } from "vite-plus/test";
import type {
  ComposerSelection,
  NewThreadComposerProps,
  PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { installDom } from "@bb-plugins/testing";
import { useSyncExternalStore, type ComponentType } from "react";
import {
  SIDE_CHATS_CHANNEL,
  SIDE_CHATS_TAB_ID,
  matchSideChatSlashPrefix,
  parseSideChatSlashCommand,
  type SideChatSummary,
} from "../src/shared/side-chats-core.ts";

installDom();
const { act, cleanup, fireEvent, waitFor, within } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { SideChatsTab, clearSideChatsCache } =
  await import("../src/app/side-chats/side-chats-tab.tsx");
const { UNDO_MS } = await import("../src/app/side-chats/held-deletes.ts");
const { toast } = await import("sonner");
const { SideChatSlashBanner } = await import("../src/app/side-chats/composer-slash.tsx");
const { mountSideChatComposerStyles } = await import("../src/app/side-chats/composer-styles.ts");
const { mountAssistantSelectionAsk } =
  await import("../src/app/side-chats/selection-content-script.ts");
const { registerSideChatOpener, openSideChatForThread, hasSideChatOpener } =
  await import("../src/app/side-chats/target.ts");

test("a selection never falls back to a hidden thread", () => {
  const calls: string[] = [];
  const register = (id: string, visible: boolean) =>
    registerSideChatOpener(
      id,
      {
        openTab: () => {
          calls.push(id);
          return true;
        },
      },
      visible,
    );
  const hidden = register("hidden", false);
  const visible = register("visible", true);
  try {
    expect(openSideChatForThread(undefined, "unknown")).toBe(true);
    visible();
    expect(hasSideChatOpener()).toBe(false);
    expect(hasSideChatOpener("unknown")).toBe(false);
    expect(openSideChatForThread(undefined, "unknown")).toBe(false);
    expect(openSideChatForThread()).toBe(false);
    expect(calls).toEqual(["visible"]);
    expect(openSideChatForThread(undefined, "hidden")).toBe(true);
  } finally {
    visible();
    hidden();
  }
});

/**
 * The new side chat's composer as `useComposers()` lists it. The harness renders
 * `NewThreadComposer` but lists only the slot's own composer.
 */
const listeners = new Set<() => void>();
let sideComposers: readonly PluginComposerApi[] = [];
function setSideComposer(selection: ComposerSelection | null, text = "") {
  const handle = {
    key: "bb.promptbox.contents-plugin-draft-side-chat-composer-thr_parent-3",
    scope: { kind: "new-thread", projectId: "proj_1" },
    selection,
    text,
    replace: (next: Parameters<PluginComposerApi["replace"]>[0]) => {
      const draft = { text: handle.text, mentions: [], attachments: [] };
      const result = typeof next === "function" ? next(draft as never) : next;
      setSideComposer(selection, result.text);
    },
  };
  sideComposers = [handle as unknown as PluginComposerApi];
  for (const listener of listeners) listener();
}
installTestPluginRuntime();
const testSdk = (
  globalThis as unknown as {
    __bbPluginRuntime: {
      pluginSdkApp: {
        useComposers: () => readonly PluginComposerApi[];
        experimental_NewThreadComposer: ComponentType<NewThreadComposerProps>;
        experimental_useFixedTabTarget: (tab: unknown) => unknown;
      };
    };
  }
).__bbPluginRuntime.pluginSdkApp;
const slotComposers = testSdk.useComposers;
testSdk.useComposers = () => [
  ...slotComposers(),
  ...useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => sideComposers,
  ),
];
/** Settles as the composer's last submit did. bb keeps the draft when it rejects. */
let lastSubmit: Promise<void> = Promise.resolve();
/** bb keeps a composer's draft by its key; the harness forgets it with the component. */
const drafts = new Map<string, string>();
const HarnessComposer = testSdk.experimental_NewThreadComposer;
testSdk.experimental_NewThreadComposer = (props) => (
  <div
    data-app-composer=""
    onChange={(event) =>
      drafts.set(props.draftKey ?? "", (event.target as unknown as HTMLTextAreaElement).value)
    }
  >
    <HarnessComposer
      {...props}
      initialPrompt={drafts.get(props.draftKey ?? "")}
      onSubmit={(request) => {
        lastSubmit = Promise.resolve(props.onSubmit(request));
        return lastSubmit.catch(() => {});
      }}
    />
    <div data-new-thread-footer="">
      <div>
        <button type="button">bb's project picker</button>
      </div>
      <div>
        <button type="button">Default</button>
      </div>
    </div>
  </div>
);

const DEFAULTS = {
  projectId: "proj_1",
  projectName: "side-demo",
  environmentId: "env_1",
  providerId: "codex",
  model: "parent-model",
  reasoningLevel: "high",
  permissionMode: "auto",
};
const PARENT_COMPOSER = {
  scope: {
    kind: "thread" as const,
    threadId: "thr_parent",
    projectId: "proj_1",
    environmentId: "env_1",
  },
  text: "Existing parent draft",
};
const COMPOSER = "bb-new-thread-composer";
const INPUT = "bb-new-thread-composer-input";
const SUBMIT = "bb-new-thread-composer-submit";

afterEach(() => {
  cleanup();
  clearSideChatsCache();
  sideComposers = [];
  drafts.clear();
  nextTarget = null;
});

function sampleChat(overrides: Partial<SideChatSummary> = {}): SideChatSummary {
  return {
    id: "thr_side_1",
    parentThreadId: "thr_parent",
    title: "What is the retry backoff?",
    createdAt: 1000,
    updatedAt: 2000,
    quotedText: null,
    status: "idle",
    lastMessagePreview: "Exponential backoff up to 30s.",
    ...overrides,
  };
}

test("parseSideChatSlashCommand and matchSideChatSlashPrefix handle /side and /btw accurately", () => {
  expect(parseSideChatSlashCommand("/side what does this flag do?")).toEqual({
    command: "side",
    question: "what does this flag do?",
  });
  expect(parseSideChatSlashCommand("  /BTW   why is it slow?\nline 2")).toEqual({
    command: "btw",
    question: "why is it slow?\nline 2",
  });
  expect(parseSideChatSlashCommand("/side")).toEqual({ command: "side", question: "" });
  expect(parseSideChatSlashCommand("/sidebar toggle")).toBeNull();
  expect(parseSideChatSlashCommand("hello /side world")).toBeNull();

  expect(matchSideChatSlashPrefix("/side test")).toEqual([{ from: 0, to: 5 }]);
  expect(matchSideChatSlashPrefix("  /btw")).toEqual([{ from: 2, to: 6 }]);
  expect(matchSideChatSlashPrefix("/sidebar")).toEqual([]);
});

test("SideChatsTab lists chats, creates a new one, promotes answer to parent composer, and deletes", async () => {
  const chats: SideChatSummary[] = [sampleChat()];
  let createdInput: unknown = null;
  let deletedInput: unknown = null;

  setSideComposer(null);
  const slot = renderSlot(
    { component: SideChatsTab },
    { threadId: "thr_parent", environment: null },
    {
      composer: PARENT_COMPOSER,
      rpc: {
        sideChatDefaults: () => DEFAULTS,
        sideChatList: () => ({ sideChats: [...chats] }),
        sideChatCreate: (input: unknown) => {
          createdInput = input;
          const next = sampleChat({
            id: "thr_side_2",
            title: "How does caching work?",
            status: "active",
          });
          chats.unshift(next);
          return { sideChat: next };
        },
        sideChatPromoteSummary: () => ({
          sideChatThreadId: "thr_side_1",
          title: "What is the retry backoff?",
          snippet: 'From side chat ("What is the retry backoff?"):\nExponential backoff up to 30s.',
        }),
        sideChatDelete: (input: unknown) => {
          deletedInput = input;
          const id = (input as { sideChatThreadId: string }).sideChatThreadId;
          const idx = chats.findIndex((item) => item.id === id);
          if (idx >= 0) chats.splice(idx, 1);
          return { deleted: true, sideChatThreadId: id };
        },
      },
    },
  );

  // Existing side chat loads and selects automatically.
  await slot.findByRole("button", { name: "Add side chat answer to parent chat" });
  expect(slot.getAllByText("What is the retry backoff?").length).toBeGreaterThan(0);

  // Click "Add to chat" — appends formatted takeaway into the parent thread composer.
  fireEvent.click(slot.getByRole("button", { name: "Add side chat answer to parent chat" }));
  await waitFor(() => {
    expect(slot.inspection.composer.text).toContain("Exponential backoff up to 30s.");
  });

  // Switch to the new side chat's composer and submit. The parent decides where it runs, so
  // the request leaves out the composer's project and environment.
  fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
  fireEvent.change(await slot.findByTestId(INPUT), {
    target: { value: "How does caching work?" },
  });
  const parentDraft = slot.inspection.composer.text;
  fireEvent.click(slot.getByTestId(SUBMIT));

  await waitFor(() => {
    expect(createdInput).toEqual({
      parentThreadId: "thr_parent",
      request: {
        providerId: "codex",
        model: "parent-model",
        reasoningLevel: "high",
        permissionMode: "auto",
        executionInputSources: {},
        input: [{ type: "text", text: "How does caching work?", mentions: [] }],
      },
    });
  });
  expect(slot.inspection.composer.text).toBe(parentDraft);
  await slot.findByRole("button", { name: "Delete side chat" });

  // Delete the newly created side chat. It leaves the list at once, and the server after Undo.
  vi.useFakeTimers();
  fireEvent.click(slot.getByRole("button", { name: "Delete side chat" }));
  expect(slot.queryAllByText("How does caching work?")).toHaveLength(0);
  expect(deletedInput).toBeNull();
  await act(async () => vi.advanceTimersByTime(UNDO_MS));
  vi.useRealTimers();
  await waitFor(() => {
    expect(deletedInput).toEqual({ sideChatThreadId: "thr_side_2" });
  });

  slot.unmount();
});

test("SideChatsTab handles fixed tab target for create (/side) and compose (quoted selection)", async () => {
  const createCalls: unknown[] = [];
  setSideComposer(null);

  const createSlot = renderSlot(
    { component: SideChatsTab },
    { threadId: "thr_parent", environment: null },
    {
      experimental_fixedTabTarget: {
        tabId: SIDE_CHATS_TAB_ID,
        target: { kind: "create", question: "Why did CI fail?" },
      },
      rpc: {
        sideChatDefaults: () => DEFAULTS,
        sideChatList: () => ({ sideChats: [] }),
        sideChatCreate: (input: unknown) => {
          createCalls.push(input);
          return {
            sideChat: sampleChat({
              id: "thr_side_ci",
              title: "Why did CI fail?",
              status: "active",
            }),
          };
        },
      },
    },
  );

  await waitFor(() => {
    expect(createCalls).toEqual([
      {
        parentThreadId: "thr_parent",
        request: { input: [{ type: "text", text: "Why did CI fail?", mentions: [] }] },
      },
    ]);
  });
  createSlot.unmount();

  clearSideChatsCache();

  const composeSlot = renderSlot(
    { component: SideChatsTab },
    { threadId: "thr_parent", environment: null },
    {
      experimental_fixedTabTarget: {
        tabId: SIDE_CHATS_TAB_ID,
        target: { kind: "compose", quotedText: "Use ResizeObserver instead of layout reads." },
      },
      rpc: {
        sideChatDefaults: () => DEFAULTS,
        sideChatList: () => ({ sideChats: [] }),
        sideChatCreate: (input: unknown) => {
          createCalls.push(input);
          return { sideChat: sampleChat({ id: "thr_side_quote" }) };
        },
      },
    },
  );

  const preview = await composeSlot.findByTestId("side-chat-quote-preview");
  expect(preview.textContent).toContain("Use ResizeObserver instead of layout reads.");
  await waitFor(() => expect(composeSlot.getByTestId(COMPOSER).dataset.focusRequest).toBe("1"));
  fireEvent.click(composeSlot.getByTestId(SUBMIT));
  await waitFor(() => {
    expect(createCalls.at(-1)).toMatchObject({
      parentThreadId: "thr_parent",
      quotedText: "Use ResizeObserver instead of layout reads.",
      request: { model: "parent-model" },
    });
  });
  composeSlot.unmount();
});

/** Asks an open tab to do something else, as `/side` does. The harness takes only a first target. */
let nextTarget: { target: unknown; clear: () => void } | null = null;
const targetListeners = new Set<() => void>();
const slotFixedTabTarget = testSdk.experimental_useFixedTabTarget;
testSdk.experimental_useFixedTabTarget = (tab) => {
  const first = slotFixedTabTarget(tab);
  const next = useSyncExternalStore(
    (listener) => {
      targetListeners.add(listener);
      return () => void targetListeners.delete(listener);
    },
    () => nextTarget,
  );
  return next ?? first;
};
function setTarget(target: unknown) {
  const set = (next: typeof nextTarget) => {
    nextTarget = next;
    for (const listener of targetListeners) listener();
  };
  set({ target, clear: () => set(null) });
}

function renderTab(options: {
  chats?: SideChatSummary[];
  create?: (input: unknown) => unknown;
  defaults?: () => unknown;
  target?: unknown;
  /** Chats whose composer is not drawn until {@link drawComposerOf} says so. */
  loading?: string[];
  environments?: Record<string, unknown>;
}) {
  let listed = options.chats ?? [];
  const { create } = options;
  return renderSlot({ component: SideChatsTab }, { threadId: "thr_parent", environment: null }, {
    composer: PARENT_COMPOSER,
    threads: Object.fromEntries([
      ...(options.chats ?? []).map((chat) => [chat.id, { status: "error", thread: null }]),
      ...(options.loading ?? []).map((id) => [id, { status: "loading", thread: null }]),
    ]),
    ...(options.environments ? { environments: options.environments } : {}),
    ...(options.target
      ? { experimental_fixedTabTarget: { tabId: SIDE_CHATS_TAB_ID, target: options.target } }
      : {}),
    rpc: {
      sideChatDefaults: options.defaults ?? (() => DEFAULTS),
      sideChatList: () => ({ sideChats: listed }),
      ...(create
        ? {
            sideChatCreate: async (input: unknown) => {
              const created = (await create(input)) as { sideChat: SideChatSummary };
              listed = [created.sideChat, ...listed];
              return created;
            },
          }
        : {}),
    },
  } as never);
}

test("removing the quoted passage sends the question without it", async () => {
  setSideComposer(null);
  const calls: unknown[] = [];
  const slot = renderTab({
    target: { kind: "compose", quotedText: "A passage" },
    create: (input) => {
      calls.push(input);
      return { sideChat: sampleChat() };
    },
  });
  await slot.findByTestId("side-chat-quote-preview");
  fireEvent.click(slot.getByRole("button", { name: "Remove quoted passage" }));
  expect(slot.queryByTestId("side-chat-quote-preview")).toBeNull();
  fireEvent.click(slot.getByTestId(SUBMIT));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).not.toHaveProperty("quotedText");
});

test("model and permission picks survive a visit to another chat, until the parent's change", async () => {
  setSideComposer({ providerId: "codex", model: "picked-model", permissionMode: "full" });
  let defaults = DEFAULTS;
  const slot = renderTab({ chats: [sampleChat()], defaults: () => defaults });
  await slot.findByRole("button", { name: "Delete side chat" });
  const openNew = async () => {
    fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
    return slot.findByTestId(COMPOSER);
  };
  const openChat = async () => {
    fireEvent.click(slot.getByRole("button", { name: "What is the retry backoff?" }));
    await slot.findByRole("button", { name: "Delete side chat" });
  };

  expect((await openNew()).dataset.defaultModel).toBe("parent-model");
  await openChat();
  expect((await openNew()).dataset).toMatchObject({
    defaultModel: "picked-model",
    defaultPermissionMode: "full",
  });

  await openChat();
  defaults = { ...DEFAULTS, model: "newer-parent-model" };
  await openNew();
  await waitFor(() =>
    expect(slot.getByTestId(COMPOSER).dataset.defaultModel).toBe("newer-parent-model"),
  );
});

test("a side chat that cannot start says why and keeps the composer and its quote", async () => {
  setSideComposer(null);
  const slot = renderTab({
    target: { kind: "compose", quotedText: "A passage" },
    create: () => {
      throw new Error("The machine is offline.");
    },
  });
  await slot.findByTestId("side-chat-quote-preview");
  fireEvent.click(slot.getByTestId(SUBMIT));
  await expect(lastSubmit).rejects.toThrow("The machine is offline.");
  await slot.findByText("The machine is offline.");
  expect(slot.getByTestId(COMPOSER)).toBeDefined();
  expect(slot.getByTestId("side-chat-quote-preview")).toBeDefined();
});

const SIDE_1 = sampleChat();
const SIDE_2 = sampleChat({ id: "thr_side_2", title: "Second chat" });
/** The view the element belongs to, and whether it takes input. */
function isInert(element: Element) {
  return element.closest("[inert]") !== null;
}

/** The tab with two chats, the first open, and a server that answers `remove`. */
async function deleteFirstChat(remove: () => unknown = () => ({ deleted: true })) {
  setSideComposer(null);
  const server = [SIDE_1, SIDE_2];
  const removed: unknown[] = [];
  const success = vi.spyOn(toast, "success");
  const failure = vi.spyOn(toast, "error");
  const dismiss = vi.spyOn(toast, "dismiss");
  const mount = () =>
    renderSlot(
      { component: SideChatsTab },
      { threadId: "thr_parent", environment: null },
      {
        composer: PARENT_COMPOSER,
        threads: {
          thr_side_1: { status: "error", thread: null },
          thr_side_2: { status: "error", thread: null },
        },
        rpc: {
          sideChatDefaults: () => DEFAULTS,
          sideChatList: () => ({ sideChats: [...server] }),
          sideChatDelete: async (input: unknown) => {
            removed.push(input);
            const answer = await remove();
            server.splice(server.indexOf(SIDE_1), 1);
            return { sideChatThreadId: "thr_side_1", ...(answer as object) };
          },
        },
      },
    );
  const slot = mount();
  await slot.findByRole("button", { name: "Delete side chat" });
  const listed = (view = slot) =>
    within(view.getByRole("navigation", { name: "Side chats list" }))
      .queryAllByRole("button")
      .map((button) => button.textContent);
  vi.useFakeTimers();
  fireEvent.click(slot.getByRole("button", { name: "Delete side chat" }));
  const options = success.mock.calls.at(-1)![1] as {
    duration: number;
    action: { label: string; onClick: () => void };
  };
  return {
    slot,
    mount,
    listed,
    removed,
    failure,
    dismiss,
    toastTitle: success.mock.calls.at(-1)![0],
    undo: () => act(async () => options.action.onClick()),
    wait: async (ms: number) => {
      await act(async () => vi.advanceTimersByTime(ms));
      await act(async () => {});
    },
    shown: (view = slot) => view.getByTestId("bb-thread-chat").dataset["threadId"],
    done() {
      vi.useRealTimers();
      for (const spy of [success, failure, dismiss]) spy.mockRestore();
    },
  };
}

test("a deleted chat leaves at once, and the server deletes it when Undo runs out", async () => {
  const view = await deleteFirstChat();
  try {
    expect(view.toastTitle).toBe(`Deleted ${SIDE_1.title}`);
    expect(view.listed()).toEqual([SIDE_2.title]);
    expect(view.shown()).toBe("thr_side_2");
    await view.wait(UNDO_MS - 1);
    expect(view.removed).toEqual([]);
    await view.wait(1);
    expect(view.dismiss).toHaveBeenCalledTimes(1);
    expect(view.removed).toEqual([{ sideChatThreadId: "thr_side_1" }]);
    expect(view.listed()).toEqual([SIDE_2.title]);
    // Too late: the toast was fading out.
    await view.undo();
    expect(view.listed()).toEqual([SIDE_2.title]);
  } finally {
    view.done();
  }
});

test("closing the tab while Undo waits keeps both: Undo works, and so does the delete", async () => {
  for (const outcome of ["undo", "delete"] as const) {
    const view = await deleteFirstChat();
    try {
      view.slot.unmount();
      const again = view.mount();
      expect(view.listed(again)).toEqual([SIDE_2.title]);
      if (outcome === "undo") await view.undo();
      else await view.wait(UNDO_MS);
      expect(view.removed).toHaveLength(outcome === "undo" ? 0 : 1);
      expect(view.listed(again)).toEqual(
        outcome === "undo" ? [SIDE_1.title, SIDE_2.title] : [SIDE_2.title],
      );
      again.unmount();
    } finally {
      view.done();
      clearSideChatsCache();
    }
  }
});

test("side chats start one at a time, and every question that fails joins the draft", async () => {
  setSideComposer(null, "Half a thought");
  const asked: string[] = [];
  const fail: (() => void)[] = [];
  const slot = renderTab({
    target: { kind: "create", question: "First?" },
    create: (input) => {
      asked.push((input as { request: { input: { text: string }[] } }).request.input[0]!.text);
      return new Promise((_resolve, reject) => fail.push(() => reject(new Error("Nope."))));
    },
  });
  await waitFor(() => expect(asked).toEqual(["First?"]));
  await act(async () => setTarget({ kind: "create", question: "Second?" }));
  expect(asked).toEqual(["First?"]);
  await act(async () => fail[0]!());
  await waitFor(() => expect(asked).toEqual(["First?", "Second?"]));
  // Another question is still on its way.
  expect(isInert(slot.getByTestId(COMPOSER))).toBe(true);
  await act(async () => fail[1]!());
  await waitFor(() => expect(sideComposers[0]?.text).toBe("Half a thought\n\nFirst?\n\nSecond?"));
  expect(isInert(slot.getByTestId(COMPOSER))).toBe(false);
});

const WORKTREE = {
  status: "ready",
  environment: {
    id: "env_1",
    status: "ready",
    hostLifecycle: "active",
    environmentProviderId: "git-worktree",
    label: "Worktree",
    host: { id: "host_1", name: "Dev PC", named: false, icon: "Laptop", machineProvider: null },
  },
};

test("a new side chat names its project and environment beside bb's session options", async () => {
  setSideComposer(null);
  const slot = renderTab({ environments: { env_1: WORKTREE } });
  const tray = await waitFor(() => {
    const found = document.querySelector<HTMLElement>("[data-ks-side-chat-tray]");
    expect(found).not.toBeNull();
    return found!;
  });
  expect(tray.parentElement?.matches("[data-new-thread-footer]")).toBe(true);
  expect([...tray.children].map((label) => label.getAttribute("title"))).toEqual([
    "Project: side-demo",
    "Environment: Worktree",
  ]);
  expect(tray.querySelector("button, a, input, [tabindex]")).toBeNull();
  // bb's pickers go; its session options stay.
  const dispose = mountSideChatComposerStyles(document, new AbortController().signal);
  const visible = (name: string) => {
    const group = slot.getByText(name).parentElement!;
    return window.getComputedStyle(group).display !== "none";
  };
  expect(visible("bb's project picker")).toBe(false);
  expect(visible("Default")).toBe(true);
  dispose();
});

test("SideChatsTab ignores stale list responses across thread switches and refreshes on realtime", async () => {
  let resolveOld: (value: { sideChats: SideChatSummary[] }) => void = () => {};
  const oldPromise = new Promise<{ sideChats: SideChatSummary[] }>((resolve) => {
    resolveOld = resolve;
  });
  let currentTitle = "Initial new thread side chat";

  const slot = renderSlot(
    { component: SideChatsTab },
    { threadId: "thr_old", environment: null },
    {
      rpc: {
        sideChatList: (input: unknown) => {
          const parentId = (input as { parentThreadId: string }).parentThreadId;
          if (parentId === "thr_old") return oldPromise;
          return {
            sideChats: [
              sampleChat({
                id: "thr_side_new",
                parentThreadId: "thr_new",
                title: currentTitle,
              }),
            ],
          };
        },
      },
    },
  );

  slot.rerender(<SideChatsTab threadId="thr_new" environment={null} />);
  await slot.findAllByText("Initial new thread side chat");

  await act(async () => {
    resolveOld({
      sideChats: [
        sampleChat({ id: "thr_side_stale", parentThreadId: "thr_old", title: "Stale chat" }),
      ],
    });
  });
  expect(slot.queryByText("Stale chat")).toBeNull();

  currentTitle = "Updated via realtime";
  await slot.behavior.emitRealtime(SIDE_CHATS_CHANNEL, {
    parentThreadId: "thr_new",
    sideChatThreadId: "thr_side_new",
    reason: "updated",
  });
  await slot.findAllByText("Updated via realtime");
  slot.unmount();
});

test("SideChatSlashBanner opens side chat on /side and /btw and preserves draft when panel declines", async () => {
  const openedTargets: unknown[] = [];
  let acceptOpen = true;

  const slot = renderSlot(
    { component: SideChatSlashBanner },
    {},
    {
      composer: {
        scope: {
          kind: "thread",
          threadId: "thr_parent",
          projectId: "proj_1",
          environmentId: null,
        },
        text: "Normal message",
      },
      experimental_panel: {
        openTab: (options) => {
          openedTargets.push(options);
          return acceptOpen;
        },
      },
    },
  );

  // Hidden for ordinary drafts.
  expect(slot.queryByTestId("side-chat-slash-banner")).toBeNull();

  // Appears for /btw draft.
  await slot.behavior.setComposerText("/btw what is the default port?");
  await slot.findByTestId("side-chat-slash-banner");
  expect(slot.getByText("/btw")).toBeDefined();

  // If panel declines, draft is preserved.
  acceptOpen = false;
  fireEvent.click(slot.getByRole("button", { name: "Ask in side chat" }));
  expect(slot.inspection.composer.text).toBe("/btw what is the default port?");

  // If panel accepts, opens Side chats with create target and clears composer.
  acceptOpen = true;
  fireEvent.click(slot.getByRole("button", { name: "Ask in side chat" }));
  expect(openedTargets.at(-1)).toMatchObject({
    tab: { id: SIDE_CHATS_TAB_ID, availability: "fixed" },
    target: { kind: "create", question: "what is the default port?" },
  });
  expect(slot.inspection.composer.text).toBe("");

  slot.unmount();
});

test("assistant selection content script shows Ask in side chat on assistant text, yields to native button, and disposes cleanly", async () => {
  const controller = new AbortController();
  const asked: string[] = [];

  // Set up an assistant message and a user message in the DOM.
  const assistant = document.createElement("div");
  assistant.setAttribute("data-message-column", "assistant");
  const p = document.createElement("p");
  p.textContent = "The scheduler retries with exponential backoff.";
  assistant.append(p);
  document.body.append(assistant);

  const userMsg = document.createElement("div");
  userMsg.setAttribute("data-message-column", "user");
  userMsg.textContent = "User prompt text";
  document.body.append(userMsg);

  // Stub requestAnimationFrame synchronously for deterministic test timing.
  const origRaf = window.requestAnimationFrame;
  const origCancelRaf = window.cancelAnimationFrame;
  window.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  window.cancelAnimationFrame = () => {};

  const dispose = mountAssistantSelectionAsk(document, controller.signal, {
    isAvailable: () => true,
    onAsk: (quote) => {
      asked.push(quote);
      return true;
    },
  });

  try {
    const button = document.querySelector<HTMLButtonElement>("button[data-ks-side-chat-selection]");
    const style = document.querySelector("style[data-ks-side-chat-selection-style]");
    expect(button).not.toBeNull();
    expect(style).not.toBeNull();
    expect(button?.hidden).toBe(true);

    // Select text inside the assistant message.
    const range = document.createRange();
    range.selectNodeContents(p.firstChild!);
    range.getBoundingClientRect = () =>
      ({
        left: 120,
        top: 180,
        right: 360,
        bottom: 200,
        width: 240,
        height: 20,
        x: 120,
        y: 180,
        toJSON: () => ({}),
      }) as DOMRect;
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new window.Event("selectionchange"));

    expect(button?.hidden).toBe(false);

    // Clicking invokes onAsk with the selected text and hides the button.
    fireEvent.click(button!);
    expect(asked).toEqual(["The scheduler retries with exponential backoff."]);
    expect(button?.hidden).toBe(true);

    // Selecting inside a user message does NOT show the button.
    const userRange = document.createRange();
    userRange.selectNodeContents(userMsg.firstChild!);
    userRange.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 100,
        right: 200,
        bottom: 120,
        width: 100,
        height: 20,
        x: 100,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    selection.removeAllRanges();
    selection.addRange(userRange);
    document.dispatchEvent(new window.Event("selectionchange"));
    expect(button?.hidden).toBe(true);

    // If BB's native selection menu already renders an "Ask in side chat" button, yield to it.
    const nativeBtn = document.createElement("button");
    nativeBtn.textContent = "Ask in side chat";
    document.body.append(nativeBtn);
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new window.Event("selectionchange"));
    expect(button?.hidden).toBe(true);
    nativeBtn.remove();

    // Disposing removes injected button and style cleanly.
    dispose();
    expect(document.querySelector("button[data-ks-side-chat-selection]")).toBeNull();
    expect(document.querySelector("style[data-ks-side-chat-selection-style]")).toBeNull();
  } finally {
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancelRaf;
    assistant.remove();
    userMsg.remove();
  }
});
