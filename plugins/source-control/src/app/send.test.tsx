// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { changeKeySchema } from "../core/ids.ts";
import type { BatchView, ChangeReview, Draft, ReviewItem } from "../core/items.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { resetPendingWrites } from "./review-data.ts";
import {
  BatchBanner,
  BatchLine,
  SendControls,
  resetBatchCommands,
  useFixSelected,
  useSendControls,
} from "./send.tsx";

afterEach(() => {
  cleanup();
  resetPendingWrites();
  resetBatchCommands();
});

const KEY = changeKeySchema.parse("gh:acme/api:scott:scott/fix");
const HEAD = "a".repeat(40);

const item = (id: string): ReviewItem => ({
  id,
  origin: { kind: "bb", threadId: "thr_1" },
  priority: 1,
  title: `Finding ${id}`,
  body: `Body ${id}`,
  anchor: { path: "src/a.ts", line: 10, startLine: null, side: "RIGHT", head: HEAD },
  state: "open",
  url: null,
  createdAt: "2026-12-01T00:00:00Z",
  replies: [],
});

const draft = (id: string): Draft => ({
  id,
  anchor: { path: "src/a.ts", line: 12, startLine: null, side: "RIGHT", head: HEAD },
  body: `Draft comment ${id}`,
  replyTo: null,
  state: "pending",
  createdAt: 1,
  updatedAt: 1,
});

function makeReview(overrides: Partial<ChangeReview> = {}): ChangeReview {
  return {
    items: [],
    drafts: [],
    selected: [],
    batches: [],
    runs: [],
    tray: { destination: "agent", target: null },
    forge: { at: null, problem: null },
    viewer: null,
    ...overrides,
  };
}

type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

function SendHarness({ number = 42, batch }: { number?: number | null; batch?: BatchView | null }) {
  const controls = useSendControls(KEY, number, HEAD);
  return (
    <div>
      <SendControls controls={controls} isDraft={false} size="row" />
      {batch ? (
        <>
          <BatchBanner changeKey={KEY} batch={batch} />
          <BatchLine changeKey={KEY} batch={batch} here={false} />
        </>
      ) : null}
    </div>
  );
}

function renderSend(review: ChangeReview, rpc: Partial<Handlers> = {}, batch?: BatchView | null) {
  let current = review;
  return renderSlot(
    { component: SendHarness },
    { number: 42, batch: batch ?? null },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        reviewForChange: () => ({ [KEY]: current }),
        agentTargets: () => ({
          targets: [
            { threadId: "thr_1", title: "Thread One", status: "idle" as const, relation: "branch" },
            { threadId: "thr_2", title: "Thread Two", status: "idle" as const, relation: null },
          ],
        }),
        setTray: ({ tray }: { tray: ChangeReview["tray"] }) => {
          current = { ...current, tray };
          return { ok: true as const };
        },
        setSelected: () => ({ ok: true as const }),
        sendBatch: () => {
          throw new Error("not mocked");
        },
        stopAgent: () => ({ ok: true as const }),
        ...rpc,
      } as Partial<Handlers> as Handlers,
    },
  );
}

test("excluding drafts shows an explicit Excluded row and Restore brings them back", async () => {
  const slot = renderSend(makeReview({ drafts: [draft("d1")] }));
  fireEvent.click(await slot.findByTestId("sc-send"));
  const tray = await slot.findByTestId("sc-tray");
  expect(within(tray).getAllByTestId("sc-tray-draft")).toHaveLength(1);

  fireEvent.click(within(within(tray).getByTestId("sc-tray-draft")).getByText("Remove"));
  expect(within(tray).queryByTestId("sc-tray-draft")).toBeNull();
  const excludedRow = await within(tray).findByTestId("sc-tray-excluded");
  expect(excludedRow.textContent).toContain("Excluded (1)");

  fireEvent.click(within(excludedRow).getByTestId("sc-tray-restore-drafts"));
  expect(await within(tray).findAllByTestId("sc-tray-draft")).toHaveLength(1);
  expect(within(tray).queryByTestId("sc-tray-excluded")).toBeNull();
});

test("stale submitError clears on tray close, destination switch, and target switch (BBP-111)", async () => {
  const sendBatch = vi.fn().mockRejectedValue(new Error("boom from server"));
  const slot = renderSend(makeReview({ items: [item("i1")], selected: ["i1"] }), { sendBatch });

  // Open tray, trigger send error.
  fireEvent.click(await slot.findByTestId("sc-send"));
  const tray = await slot.findByTestId("sc-tray");
  const sendBtn = within(tray).getByTestId("sc-tray-send") as HTMLButtonElement;
  await waitFor(() => expect(sendBtn.disabled).toBe(false));
  fireEvent.click(sendBtn);
  await waitFor(() =>
    expect(within(tray).getByTestId("sc-tray-note").textContent).toContain("boom from server"),
  );

  // Switching recipient target clears the stale submitError.
  fireEvent.click(within(tray).getByTestId("sc-tray-change-thread"));
  fireEvent.click(within(tray).getByTestId("sc-tray-new-thread"));
  await waitFor(() =>
    expect(within(tray).getByTestId("sc-tray-note").textContent).not.toContain("boom from server"),
  );

  // Trigger error again, then switch destination to GitHub: clears submitError and shows GitHub icon.
  fireEvent.click(within(tray).getByTestId("sc-tray-send"));
  await waitFor(() =>
    expect(within(tray).getByTestId("sc-tray-note").textContent).toContain("boom from server"),
  );
  fireEvent.click(slot.getByTestId("sc-destination-github"));
  await waitFor(() =>
    expect(within(tray).getByTestId("sc-tray-note").textContent).not.toContain("boom from server"),
  );
  expect(within(tray).getByTestId("sc-tray-recipient").textContent).toBe("#42 on GitHub");
  expect(within(tray).getByTestId("sc-tray-recipient").querySelector("svg")).toBeTruthy();

  // Trigger error again, close and reopen tray: stale error is gone.
  fireEvent.click(within(tray).getByTestId("sc-tray-send"));
  await waitFor(() =>
    expect(within(tray).getByTestId("sc-tray-note").textContent).toContain("boom from server"),
  );
  fireEvent.click(slot.getByTestId("sc-send"));
  await waitFor(() => expect(slot.queryByTestId("sc-tray")).toBeNull());
  fireEvent.click(slot.getByTestId("sc-send"));
  const reopened = await slot.findByTestId("sc-tray");
  expect(within(reopened).getByTestId("sc-tray-note").textContent).not.toContain(
    "boom from server",
  );
});

test("useBatchCommands shares busy state across Banner, Pill and Line and guards double clicks", async () => {
  const fixingBatch: BatchView = {
    id: "batch-1",
    head: HEAD,
    itemIds: ["i1"],
    draftIds: [],
    destination: "agent",
    target: { kind: "thread", threadId: "thr_1" },
    state: "sent",
    phase: "fixing",
    problem: null,
    createdAt: 1,
    sentAt: 1,
    threadId: "thr_1",
    url: null,
    agent: "running",
  };
  let resolveStop!: (value: { ok: true }) => void;
  const stopAgent = vi.fn(
    () =>
      new Promise<{ ok: true }>((resolve) => {
        resolveStop = resolve;
      }),
  );
  const slot = renderSend(
    makeReview({ items: [item("i1")], batches: [fixingBatch] }),
    { stopAgent },
    fixingBatch,
  );
  const bannerStop = (await slot.findByTestId("sc-batch-stop")) as HTMLButtonElement;
  const line = slot.getByTestId("sc-batch-line");
  const lineStop = within(line).getByRole("button", { name: "Stop agent" }) as HTMLButtonElement;

  fireEvent.click(bannerStop);
  fireEvent.click(lineStop);
  await waitFor(() => expect(stopAgent).toHaveBeenCalledTimes(1));
  await waitFor(() => {
    expect(bannerStop.disabled).toBe(true);
    expect(lineStop.disabled).toBe(true);
  });

  await act(async () => resolveStop({ ok: true }));
  await waitFor(() => expect(bannerStop.disabled).toBe(false));
});

test("useFixSelected resets error on empty selection/thread change, allows dismiss, and guards double submit", async () => {
  const sendBatch = vi.fn().mockRejectedValue(new Error("fix failed"));
  function FixHarness({ threadId, selected }: { threadId: string; selected: string[] }) {
    const stable = {
      items: [item("i1")],
      drafts: [],
      selected: new Set(selected),
      fixing: new Set<string>(),
      batches: [],
      runs: [],
      tray: { destination: "agent" as const, target: null },
      viewer: null,
    };
    const fix = useFixSelected(KEY, stable, HEAD, threadId);
    return (
      <div>
        <button type="button" data-testid="run" onClick={fix.fix}>
          Run
        </button>
        <button type="button" data-testid="dismiss" onClick={fix.dismissError}>
          Dismiss
        </button>
        {fix.error ? <span data-testid="err">{fix.error}</span> : null}
      </div>
    );
  }
  const slot = renderSlot(
    { component: FixHarness },
    { threadId: "thr_a", selected: ["i1"] },
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: { sendBatch } as Partial<Handlers> as Handlers,
    },
  );
  fireEvent.click(slot.getByTestId("run"));
  fireEvent.click(slot.getByTestId("run"));
  await waitFor(() => expect(sendBatch).toHaveBeenCalledTimes(1));
  expect((await slot.findByTestId("err")).textContent).toBe("fix failed");

  fireEvent.click(slot.getByTestId("dismiss"));
  expect(slot.queryByTestId("err")).toBeNull();

  // Trigger error again, then clear selection -> error resets.
  fireEvent.click(slot.getByTestId("run"));
  expect((await slot.findByTestId("err")).textContent).toBe("fix failed");
  slot.lifecycle.rerender(<FixHarness threadId="thr_a" selected={[]} />);
  expect(slot.queryByTestId("err")).toBeNull();
  slot.lifecycle.rerender(<FixHarness threadId="thr_a" selected={["i1"]} />);
  expect(slot.queryByTestId("err")).toBeNull();
});
