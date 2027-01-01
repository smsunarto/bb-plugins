// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { type ComponentType } from "react";
import { type ExperimentalPanelTabs } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeChangeDetail, makeChangeRow, makeKey } from "../../test/builders.ts";
import type { ChangeDetail } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import {
  knownPullRequest,
  rememberChange,
  resetKnownPullRequests,
  RESOLVE_MS,
} from "./open-pull-request.tsx";
import { resetPlaces } from "./open-review.ts";
import { retirePendingReview } from "./pending-review-request.ts";

const app = await loadPluginApp(() => import("./app.tsx"));
const reviewTab = app.tabs.find((tab) => tab.id === "review") as unknown as {
  component: ComponentType<{ threadId: string; environment: null; params: unknown }>;
};

const LOOKUP = "pr:acme/api#12";
const KEY = makeKey("scott/route", "acme/api", "scott");

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetKnownPullRequests();
  resetPlaces();
  retirePendingReview();
});

/** The Review tab a link opened for acme/api#12, as the panel lists it. */
const SELF: ExperimentalPanelTabs = {
  open: true,
  selectedKey: "tab-pr",
  tabs: [
    {
      key: "tab-pr",
      title: "Review · #12",
      status: null,
      closable: true,
      detail: {
        kind: "plugin",
        pluginId: "source-control",
        tab: { id: "review", context: { kind: "thread" }, availability: "action" },
        params: { pr: "acme/api#12" },
      },
    },
  ],
};

const detailShowing = (number: number | null): ChangeDetail =>
  makeChangeDetail({
    row: makeChangeRow({
      key: KEY,
      repo: "acme/api",
      title: "Route links",
      branch: "scott/route",
      number,
      author: "scott",
      sort: 0,
    }),
    head: "c0ffee",
    additions: 1,
    deletions: 0,
    status: { label: "Open", tone: "open", number, noPullRequest: number === null },
  });

function render(
  legacyChange: (input: { keys: string[]; threadId?: string }) => unknown,
  shown: number | null = 12,
  changeDetail = vi.fn((): ChangeDetail | Promise<ChangeDetail> => detailShowing(shown)),
  openTab = () => true,
) {
  const asked: unknown[] = [];
  const slot = renderSlot(
    { component: reviewTab.component as never },
    { threadId: "thread-a", environment: null, params: { pr: "acme/api#12" } } as never,
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      experimental_panel: { openTab, getTabs: () => SELF, closeTab: () => true },
      rpc: {
        legacyChange: (input: { keys: string[]; threadId?: string }) => {
          asked.push(input);
          return legacyChange(input);
        },
        changeDetail: async ({ keys }: { keys: string[] }) => ({
          [keys[0]!]: await changeDetail(),
        }),
      } as never,
    },
  );
  return { slot, asked };
}

const found = () => ({ [LOOKUP]: { key: KEY, problem: null } });

test("with no answer in time it offers GitHub and a retry; a late answer is dropped", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let answer: (value: unknown) => void = () => {};
  const { slot, asked } = render(() => new Promise((resolve) => (answer = resolve)));
  await act(async () => vi.advanceTimersByTime(RESOLVE_MS));
  expect(slot.getByRole("alert").textContent).toContain("didn't answer in time");
  await act(async () => answer(found()));
  expect(slot.inspection.experimental_panelCalls).toEqual([]);
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(asked).toHaveLength(2));
  await act(async () => answer(found()));
  await waitFor(() =>
    expect(slot.inspection.experimental_panelCalls).toMatchObject([
      { method: "openTab", options: { params: { key: KEY } } },
      { method: "closeTab" },
    ]),
  );
});

test("Try again reads a previously missing Change again even when the mapping is unchanged", async () => {
  const detail = vi
    .fn((): ChangeDetail => detailShowing(12))
    .mockReturnValueOnce({ state: "missing", problem: null });
  const { slot } = render(found, 12, detail);
  await slot.findByRole("alert");
  fireEvent.click(slot.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(slot.inspection.experimental_panelCalls).toMatchObject([
      { method: "openTab", options: { params: { key: KEY } } },
      { method: "closeTab" },
    ]),
  );
  expect(knownPullRequest(LOOKUP, "thread-a")).toEqual({ key: KEY });
});

test("a warm mapping still checks which pull request the Change shows", async () => {
  rememberChange(LOOKUP, KEY, "thread-a");
  const { slot, asked } = render(found, 13);
  expect((await slot.findByRole("alert")).textContent).toContain("shows #13 now");
  expect(asked).toEqual([]);
  expect(slot.inspection.experimental_panelCalls).toEqual([]);
  expect(slot.inspection.rpcCalls).toContainEqual(
    expect.objectContaining({
      method: "changeDetail",
      input: { keys: [KEY], prNumber: 12, threadId: "thread-a" },
    }),
  );
});

test("a thrown lookup records a temporary miss", async () => {
  const { slot } = render(async () => {
    throw new Error("offline");
  });
  expect((await slot.findByRole("alert")).textContent).toContain("offline");
  expect(knownPullRequest(LOOKUP, "thread-a")).toEqual({
    problem: expect.stringContaining("offline"),
  });
  expect(knownPullRequest(LOOKUP, "thread-a", Date.now() + 60_000)).toBeNull();
});

test.each([
  ["No signed-in GitHub account can see acme/api.", "can see acme/api"],
  ["The token has expired.", "Run gh auth login"],
])("the alert explains %s", async (reason, expected) => {
  const detail = vi.fn((): ChangeDetail => ({
    state: "missing",
    problem: { kind: "auth", site: "bb server", detail: reason },
  }));
  const { slot } = render(found, 12, detail);
  expect((await slot.findByRole("alert")).textContent).toContain(expected);
});
