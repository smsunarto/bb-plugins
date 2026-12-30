// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  deferred,
  makeChangeDetail,
  makeChangeRow,
  makeKey,
  mapKeys,
} from "../../../test/builders.ts";
import {
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import { reviewPath, type ChangeDetail } from "../../core/review.ts";
import { ReviewPanel } from "../review-entry.tsx";
import { useOpenAsk } from "./ask-panel.tsx";

const KEY = makeKey("scott/forge-host");

/** The page, and an opener outside it, as its details in bb's sidebar are. */
function ReviewPage({ subPath }: { subPath: string }) {
  const open = useOpenAsk(KEY);
  return (
    <>
      <ReviewPanel subPath={subPath} />
      <button
        type="button"
        data-testid="open-ask"
        aria-label="Open"
        onClick={(event) => open({ trigger: event.currentTarget })}
      />
    </>
  );
}

const ROW = makeChangeRow({
  key: KEY,
  title: "Route gh through the checkout host",
  branch: "scott/forge-host",
  number: 482,
  hostId: "host-a",
});

const detail = (
  overrides: Partial<Extract<ChangeDetail, { state: "change" }>> = {},
): ChangeDetail =>
  makeChangeDetail({
    row: ROW,
    head: "c0ffee",
    files: 0,
    additions: 0,
    deletions: 0,
    revision: { head: "c0ffee", base: "aaa111", source: { kind: "forge", number: 482 } },
    status: { label: "Open", tone: "open", number: 482, noPullRequest: false },
    ...overrides,
  });

const render = (rpc: Partial<Handlers>) =>
  renderSourceControl(
    ReviewPage,
    { subPath: reviewPath({ key: KEY }) },
    {
      changeDetail: ({ keys }) => mapKeys(keys, detail()),
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      changeFiles: () => ({ ok: true as const, files: [], more: false }),
      changeCommits: () => ({ ok: true as const, commits: [], more: false }),
      askForChange: ({ keys }) => mapKeys(keys, { threadId: null }),
      ...rpc,
    },
  );

const panelOf = (slot: ReturnType<typeof render>) =>
  slot.getByTestId("sc-ask-panel") as HTMLDialogElement;

beforeEach(resetReviewStores);
afterEach(cleanup);

test("nothing mounts or is asked until the first open; the panel opens on the composer and stays mounted when closed", async () => {
  const asked: unknown[] = [];
  const slot = render({
    ask: (input) => {
      asked.push(input);
      return { ok: true, threadId: "ask-1" };
    },
  });
  const trigger = await slot.findByTestId("open-ask");
  expect(slot.queryByTestId("sc-ask-panel")).toBeNull();
  fireEvent.click(trigger);
  const panel = panelOf(slot);
  expect(panel.open).toBe(true);
  expect(panel.getAttribute("aria-label")).toBe("Ask about #482");
  // Escape closes the panel from the first moment, so it holds focus until the box is there.
  expect(document.activeElement).toBe(panel);
  expect(await slot.findByRole("textbox", { name: "Question" })).toBe(document.activeElement);
  fireEvent.click(slot.getByRole("button", { name: "Close" }));
  expect(panelOf(slot).open).toBe(false);
  expect(document.activeElement).toBe(trigger);
  expect(asked).toEqual([]);
});

test("Escape closes the panel without reaching the page, and focus returns to the trigger", async () => {
  const slot = render({});
  const trigger = await slot.findByTestId("open-ask");
  // bb's own Escape ("Back to app") listens on the window.
  let pageSawEscape = 0;
  const onWindowKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") pageSawEscape += 1;
  };
  window.addEventListener("keydown", onWindowKey);
  try {
    fireEvent.click(trigger);
    const textarea = await slot.findByRole("textbox", { name: "Question" });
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
  const trigger = await slot.findByTestId("open-ask");
  fireEvent.click(trigger);
  fireEvent.change(await slot.findByRole("textbox", { name: "Question" }), {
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
  fireEvent.click(await slot.findByTestId("open-ask"));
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
  fireEvent.click(await slot.findByTestId("open-ask"));
  fireEvent.change(await slot.findByRole("textbox", { name: "Question" }), {
    target: { value: "Still there?" },
  });
  await waitFor(() => expect(slot.getByTestId("sc-ask-offline")).toBeTruthy());
  expect(slot.getByRole("button", { name: "Send question" })).toHaveProperty("disabled", true);
});

test("error and sending state are scoped per ChangeKey when switching Changes", async () => {
  const KEY_B = makeKey("scott/other");
  const ROW_B = { ...ROW, key: KEY_B, branch: "scott/other", number: 483, title: "Other" };
  let resolveA!: (value: { ok: false; message: string }) => void;
  let setSubPath!: (next: string) => void;
  function NavHarness() {
    const [subPath, set] = useState(reviewPath({ key: KEY }));
    useLayoutEffect(() => {
      setSubPath = set;
    }, []);
    return <ReviewPage subPath={subPath} />;
  }
  const slot = renderSourceControl(
    NavHarness,
    {},
    {
      changeDetail: ({ keys }) => mapKeys(keys, (k) => detail({ row: k === KEY_B ? ROW_B : ROW })),
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      changeFiles: () => ({ ok: true as const, files: [], more: false }),
      changeCommits: () => ({ ok: true as const, commits: [], more: false }),
      askForChange: ({ keys }) => mapKeys(keys, { threadId: null }),
      ask: ({ key }) => {
        if (key === KEY) {
          return new Promise((resolve) => {
            resolveA = resolve;
          });
        }
        return { ok: true, threadId: "ask-b" };
      },
    },
  );
  fireEvent.click(await slot.findByTestId("open-ask"));
  fireEvent.change(await slot.findByRole("textbox", { name: "Question" }), {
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
  fireEvent.change(await slot.findByRole("textbox", { name: "Question" }), {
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
  fireEvent.click(await slot.findByTestId("open-ask"));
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
  fireEvent.click(await slot.findByTestId("open-ask"));
  const panel = panelOf(slot);
  const titleEl = panel.querySelector(`[title="Ask about ${longBranch}"]`);
  expect(titleEl).not.toBeNull();
  expect(titleEl?.className).toContain("truncate");
  expect(slot.getByRole("button", { name: "Close" })).toBeTruthy();
  expect(slot.getByRole("button", { name: "Open as full thread" })).toBeTruthy();
});

test("the panel shows no first question until it knows of no conversation", async () => {
  const read = deferred<Record<string, { threadId: string | null }>>();
  const slot = render({ askForChange: () => read.promise });
  fireEvent.click(await slot.findByTestId("open-ask"));
  const panel = panelOf(slot);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(within(panel).getByLabelText("Reading the conversation")).toBeTruthy();
  expect(within(panel).queryByRole("textbox")).toBeNull();
  expect(panel.textContent).not.toContain("Ask about this change");
  // Escape closes it from the start.
  expect(document.activeElement === panel).toBe(true);
  await act(async () => read.resolve({ [KEY]: { threadId: "ask-1" } }));
  expect((await slot.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("ask-1");
  expect(within(panel).queryByLabelText("Reading the conversation")).toBeNull();
});

test("a step to another change with the panel open leaves focus where the reader has it", async () => {
  const KEY_B = makeKey("scott/other");
  let setSubPath!: (next: string) => void;
  function NavHarness() {
    const [subPath, set] = useState(reviewPath({ key: KEY }));
    useLayoutEffect(() => {
      setSubPath = set;
    }, []);
    return <ReviewPage subPath={subPath} />;
  }
  const slot = renderSourceControl(
    NavHarness,
    {},
    {
      changeDetail: ({ keys }) =>
        mapKeys(keys, (k) => detail({ row: { ...ROW, key: k as typeof KEY } })),
      askForChange: ({ keys }) => mapKeys(keys, { threadId: null }),
    },
  );
  fireEvent.click(await slot.findByTestId("open-ask"));
  const first = await slot.findByRole("textbox", { name: "Question" });
  const elsewhere = slot.getByRole("button", { name: "Close" });
  elsewhere.focus();
  act(() => setSubPath(reviewPath({ key: KEY_B })));
  await waitFor(() =>
    expect(slot.getByRole("textbox", { name: "Question" }) === first).toBe(false),
  );
  expect(document.activeElement === elsewhere).toBe(true);
});

test("a failed read of the conversation says so and still takes a question, which Retry keeps", async () => {
  const again = deferred<Record<string, { threadId: string | null }>>();
  let answer = () => Promise.reject<Record<string, { threadId: null }>>(new Error("bb is away"));
  const slot = render({ askForChange: () => answer() });
  fireEvent.click(await slot.findByTestId("open-ask"));
  const panel = within(panelOf(slot));
  expect(
    await panel.findByText("Couldn't read earlier questions.", {}, { timeout: 5_000 }),
  ).toBeTruthy();
  const box = panel.getByRole("textbox", { name: "Question" }) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "Why the account?" } });
  answer = () => again.promise as never;
  fireEvent.click(panel.getByRole("button", { name: "Retry" }));
  expect(await panel.findByRole("button", { name: "Retrying…" })).toBeTruthy();
  expect(panel.queryByText(/Couldn't read/)).toBeNull();
  // Never an empty warning: the row says what it does, on one line.
  const row = panel.getByRole("alert");
  expect(row.dataset.variant).toBe("default");
  expect(panel.getByText("Reading earlier questions…").className).toContain("truncate");
  expect(panel.getByRole("textbox", { name: "Question" }) === box).toBe(true);
  expect(box.value).toBe("Why the account?");
  await act(async () => again.resolve({ [KEY]: { threadId: null } }));
  await waitFor(() => expect(panel.queryByRole("button", { name: "Retrying…" })).toBeNull());
  expect(box.isConnected).toBe(true);
});
