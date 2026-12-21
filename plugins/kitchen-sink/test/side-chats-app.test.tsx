import { afterEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import {
  SIDE_CHATS_CHANNEL,
  SIDE_CHATS_TAB_ID,
  isSideChatTabTarget,
  matchSideChatSlashPrefix,
  parseSideChatSlashCommand,
  type SideChatSummary,
} from "../src/shared/side-chats-core.ts";

installDom();
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { SideChatsTab, clearSideChatsCache } =
  await import("../src/app/side-chats/side-chats-tab.tsx");
const { SideChatSlashBanner, launchSideChatFromComposer } =
  await import("../src/app/side-chats/composer-slash.tsx");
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

afterEach(() => {
  cleanup();
  clearSideChatsCache();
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

  const slot = renderSlot(
    { component: SideChatsTab },
    { threadId: "thr_parent", environment: null },
    {
      composer: {
        scope: {
          kind: "thread",
          threadId: "thr_parent",
          projectId: "proj_1",
          environmentId: null,
        },
        text: "Existing parent draft",
      },
      rpc: {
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

  // Switch to New side chat composer and submit with Enter.
  fireEvent.click(slot.getByRole("button", { name: "New side chat" }));
  const input = await slot.findByLabelText("Ask a side question");
  fireEvent.change(input, { target: { value: "How does caching work?" } });
  fireEvent.keyDown(input, { key: "Enter" });

  await waitFor(() => {
    expect(createdInput).toEqual({
      parentThreadId: "thr_parent",
      question: "How does caching work?",
    });
  });
  await slot.findByRole("button", { name: "Delete side chat" });

  // Delete the newly created side chat.
  fireEvent.click(slot.getByRole("button", { name: "Delete side chat" }));
  await waitFor(() => {
    expect(deletedInput).toEqual({ sideChatThreadId: "thr_side_2" });
  });

  slot.unmount();
});

test("SideChatsTab handles fixed tab target for create (/side) and compose (quoted selection)", async () => {
  const createCalls: unknown[] = [];

  const createSlot = renderSlot(
    { component: SideChatsTab },
    { threadId: "thr_parent", environment: null },
    {
      experimental_fixedTabTarget: {
        tabId: SIDE_CHATS_TAB_ID,
        target: { kind: "create", question: "Why did CI fail?" },
      },
      rpc: {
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
    expect(createCalls).toEqual([{ parentThreadId: "thr_parent", question: "Why did CI fail?" }]);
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
        sideChatList: () => ({ sideChats: [] }),
      },
    },
  );

  const preview = await composeSlot.findByTestId("side-chat-quote-preview");
  expect(preview.textContent).toContain("Use ResizeObserver instead of layout reads.");
  composeSlot.unmount();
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
