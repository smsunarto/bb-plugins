// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { changeKeySchema } from "../../core/ids.ts";
import { reviewPath, type ChangeDetail, type ChangeRow } from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { ReviewPanel as ReviewPage } from "../review-entry.tsx";
import { resetComposerDrafts } from "./composer-drafts.ts";
import { resetNavStores } from "./sources.ts";
import { resetPatchStores } from "./patches.ts";

const KEY = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:scott/forge-host");

const ROW: ChangeRow = {
  key: KEY,
  repo: "smsunarto/bb-plugins",
  title: "Route gh through the checkout host",
  branch: "scott/forge-host",
  baseRef: "main",
  number: 482,
  url: null,
  author: "smsunarto",
  state: "open",
  mine: true,
  asked: false,
  stack: null,
  hostId: "host-a",
  line: "",
  chips: [],
  sort: 6,
  updatedAt: new Date().toISOString(),
};

function detail(overrides: Partial<Extract<ChangeDetail, { state: "change" }>> = {}): ChangeDetail {
  return {
    state: "change",
    row: ROW,
    head: "c0ffee",
    files: 0,
    additions: 0,
    deletions: 0,
    revision: { head: "c0ffee", base: "aaa111", source: { kind: "forge", number: 482 } },
    stack: null,
    canMarkReady: false,
    ship: [],
    status: { label: "Open", tone: "open", number: 482, noPullRequest: false },
    problem: null,
    at: Date.now(),
    ...overrides,
  };
}

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

function render(rpc: Partial<Handlers>) {
  return renderSlot(
    { component: ReviewPage },
    { subPath: reviewPath({ key: KEY }) },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, detail()])),
        checksForChange: ({ keys }) =>
          Object.fromEntries(keys.map((k) => [k, { read: null, problem: null }])),
        changeFiles: () => ({ ok: true as const, files: [], more: false }),
        changeCommits: () => ({ ok: true as const, commits: [], more: false }),
        askForChange: ({ keys }) => Object.fromEntries(keys.map((k) => [k, { threadId: null }])),
        ...rpc,
      } as Handlers,
    },
  );
}

const panelOf = (slot: ReturnType<typeof render>) =>
  slot.getByTestId("sc-ask-panel") as HTMLDialogElement;

beforeEach(() => {
  resetNavStores();
  resetPatchStores();
  resetComposerDrafts();
});
afterEach(cleanup);

test("nothing mounts or is asked until the first open; the panel opens on the composer and stays mounted when closed", async () => {
  const asked: unknown[] = [];
  const slot = render({
    ask: (input) => {
      asked.push(input);
      return { ok: true, threadId: "ask-1" };
    },
  });
  const trigger = await slot.findByTestId("sc-ask-agent");
  expect(slot.queryByTestId("sc-ask-panel")).toBeNull();
  fireEvent.click(trigger);
  const panel = panelOf(slot);
  expect(panel.open).toBe(true);
  expect(panel.getAttribute("aria-label")).toBe("Ask about #482");
  expect(document.activeElement).toBe(slot.getByRole("textbox", { name: "Question" }));
  fireEvent.click(slot.getByRole("button", { name: "Close" }));
  expect(panelOf(slot).open).toBe(false);
  expect(document.activeElement).toBe(trigger);
  expect(asked).toEqual([]);
});

test("Escape closes the panel without reaching the page, and focus returns to the trigger", async () => {
  const slot = render({});
  const trigger = await slot.findByTestId("sc-ask-agent");
  // bb's own Escape ("Back to app") listens on the window.
  let pageSawEscape = 0;
  const onWindowKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") pageSawEscape += 1;
  };
  window.addEventListener("keydown", onWindowKey);
  try {
    fireEvent.click(trigger);
    const textarea = slot.getByRole("textbox", { name: "Question" });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(panelOf(slot).open).toBe(false);
    expect(pageSawEscape).toBe(0);
    expect(document.activeElement).toBe(trigger);
    // The page is still there.
    expect(slot.getByTestId("sc-review-title")).toBeTruthy();
  } finally {
    window.removeEventListener("keydown", onWindowKey);
  }
});

test("a typed question survives close and reopen; sending it once shows the Ask thread", async () => {
  const asked: unknown[] = [];
  let threadId: string | null = null;
  const slot = render({
    askForChange: ({ keys }) => Object.fromEntries(keys.map((k) => [k, { threadId }])),
    ask: (input) => {
      asked.push(input);
      threadId = "ask-1";
      return { ok: true, threadId: "ask-1" };
    },
  });
  const trigger = await slot.findByTestId("sc-ask-agent");
  fireEvent.click(trigger);
  fireEvent.change(slot.getByRole("textbox", { name: "Question" }), {
    target: { value: "Why the account?" },
  });
  fireEvent.click(slot.getByRole("button", { name: "Close" }));
  fireEvent.click(trigger);
  const textarea = slot.getByRole("textbox", { name: "Question" }) as HTMLTextAreaElement;
  expect(textarea.value).toBe("Why the account?");
  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Send question" }));
  });
  expect(asked).toEqual([{ key: KEY, text: "Why the account?" }]);
  const chat = await slot.findByTestId("bb-thread-chat");
  expect(chat.getAttribute("data-thread-id")).toBe("ask-1");
  expect(chat.getAttribute("data-variant")).toBe("compact");
  // Each open asks ThreadChat to focus its composer.
  const before = Number(chat.getAttribute("data-focus-request"));
  fireEvent.click(slot.getByRole("button", { name: "Close" }));
  fireEvent.click(trigger);
  expect(Number(slot.getByTestId("bb-thread-chat").getAttribute("data-focus-request"))).toBe(
    before + 1,
  );
});

test("with the owning thread's host away, the panel shows the conversation and says why sending waits", async () => {
  const away = detail({
    revision: {
      head: "c0ffee",
      base: "aaa111",
      source: { kind: "host", hostId: "host-a", path: "/Users/scott/bb-plugins" },
    },
    problem: { kind: "host-offline", host: "studio-mac" },
  });
  let calls = 0;
  const slot = render({
    changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, away])),
    askForChange: ({ keys }) => {
      calls += 1;
      return Object.fromEntries(keys.map((k) => [k, { threadId: "ask-1" }]));
    },
  });
  fireEvent.click(await slot.findByTestId("sc-ask-agent"));
  expect((await slot.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("ask-1");
  expect(slot.getByTestId("sc-ask-offline").textContent).toBe(
    "studio-mac is not answering, so questions wait until it is back.",
  );
  // One read, no retry loop.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls).toBe(1);
});

test("before the Ask thread exists, a host away disables the first question", async () => {
  const away = detail({
    revision: {
      head: "c0ffee",
      base: "aaa111",
      source: { kind: "host", hostId: "host-a", path: "/Users/scott/bb-plugins" },
    },
    problem: { kind: "host-offline", host: "studio-mac" },
  });
  const slot = render({
    changeDetail: ({ keys }) => Object.fromEntries(keys.map((k) => [k, away])),
  });
  fireEvent.click(await slot.findByTestId("sc-ask-agent"));
  fireEvent.change(slot.getByRole("textbox", { name: "Question" }), {
    target: { value: "Still there?" },
  });
  await waitFor(() => expect(slot.getByTestId("sc-ask-offline")).toBeTruthy());
  expect(slot.getByRole("button", { name: "Send question" })).toHaveProperty("disabled", true);
});

test("error and sending state are scoped per ChangeKey when switching Changes", async () => {
  const KEY_B = changeKeySchema.parse("gh:smsunarto/bb-plugins:smsunarto:scott/other");
  const ROW_B: ChangeRow = {
    ...ROW,
    key: KEY_B,
    branch: "scott/other",
    number: 483,
    title: "Other",
  };
  let resolveA!: (value: { ok: false; message: string }) => void;
  let setSubPath!: (next: string) => void;
  function NavHarness() {
    const [subPath, set] = useState(reviewPath({ key: KEY }));
    useLayoutEffect(() => {
      setSubPath = set;
    }, []);
    return <ReviewPage subPath={subPath} />;
  }
  const rpc: Partial<Handlers> = {
    changeDetail: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, detail({ row: k === KEY_B ? ROW_B : ROW })])),
    checksForChange: ({ keys }) =>
      Object.fromEntries(keys.map((k) => [k, { read: null, problem: null }])),
    changeFiles: () => ({ ok: true as const, files: [], more: false }),
    changeCommits: () => ({ ok: true as const, commits: [], more: false }),
    askForChange: ({ keys }) => Object.fromEntries(keys.map((k) => [k, { threadId: null }])),
    ask: ({ key }) => {
      if (key === KEY) {
        return new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      return { ok: true, threadId: "ask-b" };
    },
  };
  const slot = renderSlot(
    { component: NavHarness },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: rpc as Handlers,
    },
  );
  fireEvent.click(await slot.findByTestId("sc-ask-agent"));
  fireEvent.change(slot.getByRole("textbox", { name: "Question" }), {
    target: { value: "Question on A" },
  });
  fireEvent.click(slot.getByRole("button", { name: "Send question" }));
  // While A is in flight, switch to Change B.
  act(() => setSubPath(reviewPath({ key: KEY_B })));
  await waitFor(() =>
    expect((slot.getByTestId("sc-ask-panel") as HTMLDialogElement).getAttribute("aria-label")).toBe(
      "Ask about #483",
    ),
  );
  // Change B's send button is not disabled by Change A's in-flight request.
  fireEvent.change(slot.getByRole("textbox", { name: "Question" }), {
    target: { value: "Question on B" },
  });
  expect(slot.getByRole("button", { name: "Send question" })).toHaveProperty("disabled", false);
  // Change A fails asynchronously: its error must not bleed into Change B.
  await act(async () => {
    resolveA({ ok: false, message: "A failed to send" });
    await Promise.resolve();
  });
  expect(slot.queryByText("A failed to send")).toBeNull();
  // Switching back to A shows A's error.
  act(() => setSubPath(reviewPath({ key: KEY })));
  expect(await slot.findByText("A failed to send")).toBeTruthy();
});

test("Escape inside an inline ThreadChat popup does not close AskPanel", async () => {
  const slot = render({
    askForChange: ({ keys }) => Object.fromEntries(keys.map((k) => [k, { threadId: "ask-1" }])),
  });
  fireEvent.click(await slot.findByTestId("sc-ask-agent"));
  const panel = panelOf(slot);
  const chat = await slot.findByTestId("bb-thread-chat");
  // Simulate ThreadChat opening an inline slash/mention listbox inside AskPanel.
  const popup = document.createElement("div");
  popup.setAttribute("role", "listbox");
  const option = document.createElement("button");
  option.textContent = "/plan";
  popup.append(option);
  await act(async () => {
    chat.append(popup);
    await Promise.resolve();
  });
  option.focus();
  fireEvent.keyDown(option, { key: "Escape" });
  expect(panel.open).toBe(true);
  // Once the popup closes, Escape closes AskPanel normally.
  await act(async () => {
    popup.remove();
    await Promise.resolve();
  });
  fireEvent.keyDown(chat, { key: "Escape" });
  expect(panel.open).toBe(false);
});

test("AskPanel truncates long branch titles without pushing action buttons out", async () => {
  const longBranch = "scott/very-long-branch-name-that-would-otherwise-overflow-the-header-bar";
  const slot = render({
    changeDetail: ({ keys }) =>
      Object.fromEntries(
        keys.map((k) => [k, detail({ row: { ...ROW, number: null, branch: longBranch } })]),
      ),
  });
  fireEvent.click(await slot.findByTestId("sc-ask-agent"));
  const panel = panelOf(slot);
  const titleEl = panel.querySelector(`[title="Ask about ${longBranch}"]`);
  expect(titleEl).not.toBeNull();
  expect(titleEl?.className).toContain("truncate");
  expect(slot.getByRole("button", { name: "Close" })).toBeTruthy();
  expect(slot.getByRole("button", { name: "Open as full thread" })).toBeTruthy();
});
