import { afterEach, expect, jest, spyOn, test } from "bun:test";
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
  isSideChatTabTarget,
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
const { initialSideChatsState, liveView, sideChatsReducer } =
  await import("../src/app/side-chats/side-chats-state.ts");
const { SideChatSlashBanner, launchSideChatFromComposer } =
  await import("../src/app/side-chats/composer-slash.tsx");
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
/** Draws an opened chat's composer, which lets the chat take the screen. */
async function drawComposerOf(...chatIds: string[]) {
  await act(async () => {
    const drawn = chatIds.map((threadId) => ({
      key: `opened-${threadId}`,
      scope: { ...PARENT_COMPOSER.scope, threadId },
    }));
    sideComposers = [...sideComposers, ...(drawn as unknown as PluginComposerApi[])];
    for (const listener of listeners) listener();
  });
}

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

test("isSideChatTabTarget validates create, compose, and select targets", () => {
  expect(isSideChatTabTarget({ kind: "create", question: "Why?" })).toBe(true);
  expect(isSideChatTabTarget({ kind: "create", question: "   " })).toBe(false);
  expect(isSideChatTabTarget({ kind: "compose", quotedText: "foo" })).toBe(true);
  expect(isSideChatTabTarget({ kind: "select", sideChatThreadId: "thr_1" })).toBe(true);
  expect(isSideChatTabTarget({ kind: "other" })).toBe(false);
  expect(isSideChatTabTarget(null)).toBe(false);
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
  jest.useFakeTimers();
  fireEvent.click(slot.getByRole("button", { name: "Delete side chat" }));
  expect(slot.queryAllByText("How does caching work?")).toHaveLength(0);
  expect(deletedInput).toBeNull();
  await act(async () => jest.advanceTimersByTime(UNDO_MS));
  jest.useRealTimers();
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

test("the new side chat's composer starts from the parent, in its own draft, without focus", async () => {
  setSideComposer(null);
  const slot = renderTab({});
  const composer = await slot.findByTestId(COMPOSER);
  expect(composer.dataset).toMatchObject({
    draftKey: "side-chat-composer-thr_parent",
    defaultProjectId: "proj_1",
    defaultProviderId: "codex",
    defaultModel: "parent-model",
    defaultReasoningLevel: "high",
    defaultPermissionMode: "auto",
    defaultEnvironment: JSON.stringify({ type: "reuse", environmentId: "env_1" }),
    focusRequest: "0",
  });
  expect(slot.inspection.composer.text).toBe("Existing parent draft");
  fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
  await waitFor(() => expect(composer.dataset.focusRequest).toBe("1"));
});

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

test("a /side question that cannot start joins the draft already in the side composer", async () => {
  setSideComposer(null, "Half a thought");
  const slot = renderTab({
    target: { kind: "create", question: "Why did CI fail?" },
    create: () => {
      throw new Error("Nope.");
    },
  });
  await slot.findByText("Nope.");
  await waitFor(() => expect(sideComposers[0]?.text).toBe("Half a thought\n\nWhy did CI fail?"));
  expect(slot.inspection.composer.text).toBe("Existing parent draft");
});

test("without the parent's defaults the tab offers a retry instead of a wrong composer", async () => {
  setSideComposer(null);
  let fail = true;
  const slot = renderTab({
    defaults: () => {
      if (fail) throw new Error("Not reachable.");
      return DEFAULTS;
    },
  });
  await slot.findByText("Not reachable.");
  expect(slot.queryByTestId(COMPOSER)).toBeNull();
  expect(slot.getByTestId("side-chats-loading")).toBeDefined();
  fail = false;
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  await slot.findByTestId(COMPOSER);
  expect(slot.queryByText("Not reachable.")).toBeNull();
});

const SIDE_1 = sampleChat();
const SIDE_2 = sampleChat({ id: "thr_side_2", title: "Second chat" });
/** The view the element belongs to, and whether it takes input. */
function isInert(element: Element) {
  return element.closest("[inert]") !== null;
}
function focusRequest(element: HTMLElement) {
  return element.dataset.focusRequest;
}

test("an opened chat shows the main thread's own composer with its permission picker", async () => {
  setSideComposer(null);
  const slot = renderTab({ chats: [SIDE_1] });
  expect((await slot.findByTestId("bb-thread-chat")).dataset).toMatchObject({
    threadId: "thr_side_1",
    variant: "full",
    permissionPolicy: "editable",
  });
});

test("a tab that opens by itself moves no focus, and picking a chat does", async () => {
  setSideComposer(null);
  const slot = renderTab({ chats: [SIDE_1, SIDE_2], loading: ["thr_side_1"] });
  const first = await slot.findByTestId("bb-thread-chat");
  expect(isInert(first)).toBe(true);
  expect(focusRequest(first)).toBe("0");
  await drawComposerOf("thr_side_1");
  // On screen and taking input, but nobody asked for focus.
  await waitFor(() => expect(isInert(first)).toBe(false));
  expect(focusRequest(first)).toBe("0");

  fireEvent.click(slot.getByRole("button", { name: "Second chat" }));
  await waitFor(() =>
    expect(slot.getByTestId("bb-thread-chat").dataset).toMatchObject({
      threadId: "thr_side_2",
      focusRequest: "1",
    }),
  );
});

test("deleting a chat opens the next one without moving focus", async () => {
  setSideComposer(null);
  const slot = renderSlot(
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
        sideChatList: () => ({ sideChats: [SIDE_1, SIDE_2] }),
        sideChatDelete: () => ({ deleted: true, sideChatThreadId: "thr_side_1" }),
      },
    },
  );
  fireEvent.click(await slot.findByRole("button", { name: "Delete side chat" }));
  await waitFor(() =>
    expect(slot.getByTestId("bb-thread-chat").dataset.threadId).toBe("thr_side_2"),
  );
  expect(focusRequest(slot.getByTestId("bb-thread-chat"))).toBe("0");
});

/** The tab with two chats, the first open, and a server that answers `remove`. */
async function deleteFirstChat(remove: () => unknown = () => ({ deleted: true })) {
  setSideComposer(null);
  const server = [SIDE_1, SIDE_2];
  const removed: unknown[] = [];
  const success = spyOn(toast, "success");
  const failure = spyOn(toast, "error");
  const dismiss = spyOn(toast, "dismiss");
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
  jest.useFakeTimers();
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
      await act(async () => jest.advanceTimersByTime(ms));
      await act(async () => {});
    },
    shown: (view = slot) => view.getByTestId("bb-thread-chat").dataset["threadId"],
    done() {
      jest.useRealTimers();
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

test("Undo brings a deleted chat back, open and in its place", async () => {
  const view = await deleteFirstChat();
  try {
    await view.undo();
    expect(view.listed()).toEqual([SIDE_1.title, SIDE_2.title]);
    expect(view.shown()).toBe("thr_side_1");
    await view.wait(UNDO_MS * 2);
    expect(view.removed).toEqual([]);
  } finally {
    view.done();
  }
});

test("a chat the server would not delete comes back, and says why", async () => {
  const view = await deleteFirstChat(() => Promise.reject(new Error("Machine offline")));
  try {
    await view.wait(UNDO_MS);
    expect(view.listed()).toEqual([SIDE_1.title, SIDE_2.title]);
    // Nobody asked to go back to it.
    expect(view.shown()).toBe("thr_side_2");
    expect(view.failure).toHaveBeenCalledWith(`Could not delete ${SIDE_1.title}`, {
      description: "Machine offline",
    });
  } finally {
    view.done();
  }
});

test("a list read again while Undo waits still leaves the deleted chat out", async () => {
  const view = await deleteFirstChat();
  try {
    await act(async () =>
      view.slot.behavior.emitRealtime(SIDE_CHATS_CHANNEL, {
        parentThreadId: "thr_parent",
        reason: "updated",
      }),
    );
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

test("a reload while Undo waits leaves the chat as it was", async () => {
  const view = await deleteFirstChat();
  try {
    view.slot.unmount();
    // What a reload does to this page's memory.
    clearSideChatsCache();
    const again = view.mount();
    await view.wait(UNDO_MS * 2);
    expect(view.removed).toEqual([]);
    expect(view.listed(again)).toEqual([SIDE_1.title, SIDE_2.title]);
  } finally {
    view.done();
  }
});

test("the composer that sent stays on screen, inert, until the opened chat has one", async () => {
  setSideComposer(null);
  let creates = 0;
  const slot = renderTab({
    loading: ["thr_side_1"],
    create: () => {
      creates += 1;
      return { sideChat: SIDE_1 };
    },
  });
  const composer = await slot.findByTestId(COMPOSER);
  expect(isInert(composer)).toBe(false);
  fireEvent.click(slot.getByTestId(SUBMIT));
  // At once, so that a second Enter has nothing to go to.
  expect(isInert(slot.getByTestId(COMPOSER))).toBe(true);
  let settled = false;
  void lastSubmit.then(() => (settled = true));

  const incoming = await slot.findByRole("button", { name: "Delete side chat", hidden: true });
  expect(isInert(incoming)).toBe(true);
  expect(slot.getByTestId(COMPOSER)).toBe(composer);
  expect(isInert(composer)).toBe(true);
  // bb shows the question as being sent for as long as this has not settled.
  expect(settled).toBe(false);
  expect(slot.getByText("Starting side chat…")).toBeDefined();

  await drawComposerOf("thr_side_1");
  expect(slot.queryByTestId(COMPOSER)).toBeNull();
  expect(isInert(incoming)).toBe(false);
  await waitFor(() => expect(settled).toBe(true));
  expect(focusRequest(slot.getByTestId("bb-thread-chat"))).toBe("1");
  expect(creates).toBe(1);
});

test("a new chat does not take focus from wherever the user went meanwhile", async () => {
  setSideComposer(null);
  let finish: (value: unknown) => void = () => {};
  const slot = renderTab({ create: () => new Promise((resolve) => (finish = resolve)) });
  fireEvent.click(await slot.findByTestId(SUBMIT));
  const main = document.createElement("input");
  document.body.append(main);
  try {
    main.focus();
    await waitFor(() => expect(slot.getByText("Starting side chat…")).toBeDefined());
    await act(async () => finish({ sideChat: SIDE_1 }));
    await drawComposerOf("thr_side_1");
    expect(focusRequest(await slot.findByTestId("bb-thread-chat"))).toBe("0");
  } finally {
    main.remove();
  }
});

test("a failed question gives the composer its focus back", async () => {
  setSideComposer(null);
  const slot = renderTab({
    create: () => {
      throw new Error("Nope.");
    },
  });
  const composer = await slot.findByTestId(COMPOSER);
  expect(focusRequest(composer)).toBe("0");
  fireEvent.click(slot.getByTestId(SUBMIT));
  await slot.findByText("Nope.");
  expect(slot.getByTestId(COMPOSER)).toBe(composer);
  expect(isInert(composer)).toBe(false);
  expect(focusRequest(composer)).toBe("1");
});

test("New shows a placeholder, not the chat being left, while the defaults are missing", async () => {
  setSideComposer(null);
  let fail = true;
  const slot = renderTab({
    chats: [SIDE_1],
    defaults: () => {
      if (fail) throw new Error("Not reachable.");
      return DEFAULTS;
    },
  });
  await slot.findByTestId("bb-thread-chat");
  fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
  expect(slot.queryByTestId("bb-thread-chat")).toBeNull();
  expect(slot.getByTestId("side-chats-loading")).toBeDefined();
  await slot.findByText("Not reachable.");
  fail = false;
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  expect(focusRequest(await slot.findByTestId(COMPOSER))).toBe("1");
});

test("the chat being left takes no input while the new composer loads", async () => {
  // No composer is listed yet, so the new one is not drawn.
  const slot = renderTab({ chats: [SIDE_1] });
  const chat = await slot.findByTestId("bb-thread-chat");
  await waitFor(() => expect(slot.queryByTestId("side-chats-loading")).toBeNull());
  await waitFor(() => expect(isInert(chat)).toBe(false));
  fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
  expect(isInert(slot.getByTestId("bb-thread-chat"))).toBe(true);
  expect(isInert(await slot.findByTestId(COMPOSER))).toBe(true);
  await act(async () => setSideComposer(null));
  expect(slot.queryByTestId("bb-thread-chat")).toBeNull();
  expect(isInert(slot.getByTestId(COMPOSER))).toBe(false);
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

/**
 * `/side First?` with a slow create, away to the open chat, and back to "+ New", where the next
 * question would be sent.
 */
async function newChatDuringCreate() {
  const asked: string[] = [];
  const settle: { ok: (chat: SideChatSummary) => void; fail: () => void }[] = [];
  const slot = renderTab({
    chats: [SIDE_1],
    loading: ["thr_side_2"],
    create: (input) => {
      asked.push((input as { request: { input: { text: string }[] } }).request.input[0]!.text);
      return new Promise((resolve, reject) =>
        settle.push({
          ok: (sideChat) => resolve({ sideChat }),
          fail: () => reject(new Error("Nope.")),
        }),
      );
    },
  });
  await slot.findByTestId("bb-thread-chat");
  await act(async () => setTarget({ kind: "create", question: "First?" }));
  await waitFor(() => expect(asked).toEqual(["First?"]));
  fireEvent.click(slot.getByRole("button", { name: SIDE_1.title }));
  await waitFor(() => expect(isInert(slot.getByTestId("bb-thread-chat"))).toBe(false));
  fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
  return { slot, asked, settle, composer: await slot.findByTestId(COMPOSER) };
}

test("New during a create waits for it, and opens the chat it makes", async () => {
  setSideComposer(null);
  const { slot, asked, settle, composer } = await newChatDuringCreate();
  expect(isInert(composer)).toBe(true);
  expect(slot.getByText("Starting side chat…")).toBeDefined();
  // A second /side still waits its turn.
  await act(async () => setTarget({ kind: "create", question: "Second?" }));
  expect(asked).toEqual(["First?"]);
  await act(async () => settle[0]!.ok(sampleChat({ id: "thr_side_3", title: "First?" })));
  await waitFor(() => expect(asked).toEqual(["First?", "Second?"]));
  expect(isInert(slot.getByTestId(COMPOSER))).toBe(true);

  const sending = slot.getByTestId(COMPOSER);
  await act(async () => settle[1]!.ok(SIDE_2));
  expect(slot.getByTestId(COMPOSER)).toBe(sending);
  expect(isInert(sending)).toBe(true);
  await drawComposerOf("thr_side_2");
  expect(slot.getByTestId("bb-thread-chat").dataset.threadId).toBe("thr_side_2");
});

test("New during a create that fails gets the question, then takes input", async () => {
  setSideComposer(null, "Half a thought");
  const { slot, settle, composer } = await newChatDuringCreate();
  expect(isInert(composer)).toBe(true);
  await act(async () => settle[0]!.fail());
  await slot.findByText("Nope.");
  await waitFor(() => expect(sideComposers[0]?.text).toBe("Half a thought\n\nFirst?"));
  expect(slot.getByTestId(COMPOSER)).toBe(composer);
  expect(isInert(composer)).toBe(false);
  expect(Number(focusRequest(composer))).toBeGreaterThan(0);
});

test("deleting the last chat during a create leaves no composer to send from", () => {
  let state = initialSideChatsState([SIDE_1]);
  state = sideChatsReducer(state, { type: "create_started", canCompose: true });
  state = sideChatsReducer(state, { type: "select_chat", chatId: SIDE_1.id });
  state = sideChatsReducer(state, { type: "list_edited", sideChats: [] });
  state = sideChatsReducer(state, { type: "view_ready", view: "new" });
  expect(state.view).toEqual({ phase: "creating", shown: "new" });
  expect(liveView(state.view)).toBeNull();
});

test("a new chat gone before it opened leaves a composer that can send", async () => {
  setSideComposer(null);
  let created = false;
  const slot = renderSlot(
    { component: SideChatsTab },
    { threadId: "thr_parent", environment: null },
    {
      composer: PARENT_COMPOSER,
      threads: { thr_side_1: { status: "loading", thread: null } },
      rpc: {
        sideChatDefaults: () => DEFAULTS,
        // Deleted elsewhere by the time the list is read again.
        sideChatList: () => ({ sideChats: [] }),
        sideChatCreate: () => {
          created = true;
          return { sideChat: SIDE_1 };
        },
      },
    } as never,
  );
  const sent = await slot.findByTestId(COMPOSER);
  fireEvent.click(slot.getByTestId(SUBMIT));
  await waitFor(() => expect(created).toBe(true));
  await waitFor(() => expect(isInert(slot.getByTestId(COMPOSER))).toBe(false));
  // bb shows the one that sent as sending for as long as it is there.
  expect(slot.getByTestId(COMPOSER)).not.toBe(sent);
  await lastSubmit;
});

test("a typed draft survives a visit to another chat", async () => {
  setSideComposer(null);
  const slot = renderTab({ chats: [SIDE_1] });
  await slot.findByTestId("bb-thread-chat");
  fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
  fireEvent.change(await slot.findByTestId(INPUT), { target: { value: "Half a question" } });
  fireEvent.click(slot.getByRole("button", { name: SIDE_1.title }));
  await slot.findByTestId("bb-thread-chat");
  expect(slot.queryByTestId(INPUT)).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
  expect(((await slot.findByTestId(INPUT)) as HTMLTextAreaElement).value).toBe("Half a question");
});

test("the main composer's draft never appears in the side composer, nor is cleared by it", async () => {
  setSideComposer(null);
  const slot = renderTab({ create: () => ({ sideChat: SIDE_1 }) });
  const input = (await slot.findByTestId(INPUT)) as HTMLTextAreaElement;
  expect(input.value).toBe("");
  await slot.behavior.setComposerText("A longer parent draft");
  expect(input.value).toBe("");
  fireEvent.change(input, { target: { value: "A side question" } });
  expect(slot.inspection.composer.text).toBe("A longer parent draft");
  fireEvent.click(slot.getByTestId(SUBMIT));
  await drawComposerOf("thr_side_1");
  await waitFor(() => expect(slot.queryByTestId(COMPOSER)).toBeNull());
  expect(slot.inspection.composer.text).toBe("A longer parent draft");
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

test("the environment label is the machine's name when bb names the machine", async () => {
  setSideComposer(null);
  const { environment } = WORKTREE;
  renderTab({
    environments: {
      env_1: {
        status: "ready",
        environment: { ...environment, host: { ...environment.host, named: true } },
      },
    },
  });
  await waitFor(() =>
    expect(
      document.querySelector("[data-ks-side-chat-tray] > :last-child")?.getAttribute("title"),
    ).toBe("Environment: Dev PC"),
  );
});

test("a parent without an environment names only its project", async () => {
  setSideComposer(null);
  renderTab({ defaults: () => ({ ...DEFAULTS, environmentId: null }) });
  await waitFor(() =>
    expect(document.querySelector("[data-ks-side-chat-tray]")?.textContent).toBe("side-demo"),
  );
});

test("the composer's style hack is added once and leaves with the content script", () => {
  const controller = new AbortController();
  const selector = "style[data-ks-side-chat-composer-style]";
  mountSideChatComposerStyles(document, controller.signal);
  expect(document.querySelectorAll(selector)).toHaveLength(1);
  controller.abort();
  expect(document.querySelectorAll(selector)).toHaveLength(0);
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

test("launchSideChatFromComposer opens compose mode when /side has no question", () => {
  let replaced: unknown = null;
  let opened: unknown = null;
  const fakeComposer = {
    text: "/side",
    replace: (next: unknown) => {
      replaced = next;
    },
  };
  const fakePanel = {
    openTab: (opts: unknown) => {
      opened = opts;
      return true;
    },
  };
  expect(launchSideChatFromComposer(fakeComposer as never, fakePanel as never)).toBe(true);
  expect(opened).toMatchObject({
    tab: { id: SIDE_CHATS_TAB_ID },
    target: { kind: "compose" },
  });
  expect(replaced).toEqual({ text: "", mentions: [] });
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
