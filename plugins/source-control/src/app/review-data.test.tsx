// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot, type PluginRpcTestHandlers } from "@get-bb/plugin-sdk/testing/app";
import { changeKeySchema } from "../core/ids.ts";
import type { ChangeReview } from "../core/items.ts";
import type { GuideView } from "../core/guide.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { resetPendingWrites, useChangeReview, useReviewActions } from "./review-data.ts";
import { resetPendingViewed, useGuide, useViewedActions } from "./guide-data.ts";

const toastErrors = vi.hoisted(() => [] as { message: string; description?: string }[]);
vi.mock("sonner", () => ({
  toast: {
    error: (message: string, opts?: { description?: string }) => {
      toastErrors.push({ message, description: opts?.description });
    },
  },
}));

afterEach(() => {
  cleanup();
  resetPendingWrites();
  resetPendingViewed();
  toastErrors.length = 0;
});

const KEY_A = changeKeySchema.parse("gh:acme/api:scott:scott/a");
const KEY_B = changeKeySchema.parse("gh:acme/api:scott:scott/b");
type Handlers = PluginRpcTestHandlers<typeof sourceControlContract>;

const emptyReview = (): ChangeReview => ({
  items: [],
  drafts: [],
  selected: [],
  batches: [],
  runs: [],
  tray: { destination: "agent", target: null },
  forge: { at: null, problem: null },
  viewer: null,
});

test("rapid check -> uncheck -> check preserves newer write when older write fails, and isolates subscribers per ChangeKey", async () => {
  const deferred: { resolve: () => void; reject: (err: Error) => void }[] = [];

  function WatcherA() {
    const { stable } = useChangeReview(KEY_A);
    const actions = useReviewActions(KEY_A);
    return (
      <div>
        <span data-testid="checked-a">{String(stable.selected.has("i1"))}</span>
        <button
          type="button"
          data-testid="check-a"
          onClick={() => actions.setSelected(["i1"], true)}
        >
          Check
        </button>
        <button
          type="button"
          data-testid="uncheck-a"
          onClick={() => actions.setSelected(["i1"], false)}
        >
          Uncheck
        </button>
        <button
          type="button"
          data-testid="tray-a"
          onClick={() => actions.setTray({ destination: "github", target: null })}
        >
          Tray
        </button>
      </div>
    );
  }

  const onRenderB = vi.fn();

  function WatcherB() {
    useChangeReview(KEY_B);
    onRenderB();
    return <span data-testid="b-ok">ok</span>;
  }

  function Both() {
    return (
      <>
        <WatcherA />
        <WatcherB />
      </>
    );
  }

  const slot = renderSlot(
    { component: Both },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        reviewForChange: ({ keys }) => Object.fromEntries(keys.map((k) => [k, emptyReview()])),
        setSelected: () =>
          new Promise<{ ok: true }>((resolve, reject) => {
            deferred.push({
              resolve: () => resolve({ ok: true }),
              reject,
            });
          }),
        setTray: () => Promise.reject(new Error("tray denied")),
      } as Partial<Handlers> as Handlers,
    },
  );

  await waitFor(() => expect(slot.getByTestId("checked-a").textContent).toBe("false"));
  const beforeB = onRenderB.mock.calls.length;

  // Rapid check (token 1) -> uncheck (token 2) -> check (token 3).
  fireEvent.click(slot.getByTestId("check-a"));
  fireEvent.click(slot.getByTestId("uncheck-a"));
  fireEvent.click(slot.getByTestId("check-a"));
  expect(slot.getByTestId("checked-a").textContent).toBe("true");

  // Subscriber on Change B was NOT re-rendered by Change A's pending writes!
  expect(onRenderB.mock.calls.length).toBe(beforeB);

  await waitFor(() => expect(deferred).toHaveLength(3));
  // Older write #1 (which also had value `true`) fails: token guard prevents wiping token #3!
  await act(async () => deferred[0]!.reject(new Error("old network error")));
  expect(slot.getByTestId("checked-a").textContent).toBe("true");
  expect(toastErrors).toContainEqual({
    message: "Couldn't update selection",
    description: "old network error",
  });

  // Failed setTray surfaces toast.error instead of swallowing.
  fireEvent.click(slot.getByTestId("tray-a"));
  await waitFor(() =>
    expect(toastErrors).toContainEqual({
      message: "Couldn't update send target",
      description: "tray denied",
    }),
  );
});

test("guide-data surfaces failed setViewed via toast.error and preserves newer optimistic toggle", async () => {
  const deferred: { reject: (err: Error) => void }[] = [];
  const guideView: GuideView = {
    state: "none",
    phase: "none",
    threadId: null,
    revision: "a".repeat(40),
    guide: null,
    problem: null,
    viewed: [],
  };
  function Harness() {
    const { view } = useGuide(KEY_A);
    const { setViewed } = useViewedActions(KEY_A);
    const isViewed = view?.viewed.some((v) => v.path === "a.ts") ?? false;
    return (
      <div>
        <span data-testid="viewed">{String(isViewed)}</span>
        <button type="button" data-testid="v-true" onClick={() => setViewed("a.ts", "blob1", true)}>
          View
        </button>
        <button
          type="button"
          data-testid="v-false"
          onClick={() => setViewed("a.ts", "blob1", false)}
        >
          Unview
        </button>
      </div>
    );
  }
  const slot = renderSlot(
    { component: Harness },
    {},
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        guideForChange: () => ({ [KEY_A]: guideView }),
        setViewed: () =>
          new Promise<{ ok: true }>((_, reject) => {
            deferred.push({ reject });
          }),
      } as Partial<Handlers> as Handlers,
    },
  );
  await waitFor(() => expect(slot.getByTestId("viewed").textContent).toBe("false"));
  fireEvent.click(slot.getByTestId("v-true"));
  fireEvent.click(slot.getByTestId("v-false"));
  fireEvent.click(slot.getByTestId("v-true"));
  expect(slot.getByTestId("viewed").textContent).toBe("true");

  await waitFor(() => expect(deferred).toHaveLength(3));
  await act(async () => deferred[0]!.reject(new Error("viewed offline")));
  expect(slot.getByTestId("viewed").textContent).toBe("true");
  expect(toastErrors).toContainEqual({
    message: "Couldn't update viewed status",
    description: "viewed offline",
  });
});
