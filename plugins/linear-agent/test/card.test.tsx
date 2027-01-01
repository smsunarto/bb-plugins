// @vitest-environment jsdom
/**
 * Phase 5: the linked-issue card (src/app/linked-issue.tsx). A thread with no
 * linked issue shows nothing and reserves no space; a linked one shows its
 * identifier and title at once, holds the state's place with a placeholder
 * until Linear answers, then shows the state, or the last one marked stale,
 * or that it is unavailable. Clicking opens bb's URL for the issue.
 */
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { failedRead } from "@bb-plugins/testing/unanswered";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  LinkedIssueRow,
  LinkedIssueSummary,
  STATE_SLOT,
  useLinkedIssueVisible,
} from "../src/app/linked-issue.tsx";
import { contract, type IssueStateRead, type LinkedIssue } from "../src/shared/contract.ts";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const ISSUE: NonNullable<LinkedIssue> = {
  identifier: "ENG-42",
  title: "Fix the login redirect that sends users back to the sign-in page after they authenticate",
  url: "https://linear.app/acme/issue/ENG-42",
};
const STARTED: IssueStateRead = {
  state: { name: "In Progress", type: "started", color: "#f2c94c" },
  stale: false,
  error: null,
};

const props = { threadId: "thr_1", projectId: "proj_1", environment: null };
const segmentProps = {
  ...props,
  segments: [{ key: "linear-agent/linked-issue", pluginId: "linear-agent" }],
  isExpanded: false,
  onToggle: () => {},
  toggleRef: () => {},
  collapseRef: () => {},
};

/** Handlers for the card's two reads; `state` may hold the answer back, or be a function. */
function rpc(
  linked: LinkedIssue,
  state: IssueStateRead | Promise<IssueStateRead> | (() => Promise<IssueStateRead>) = STARTED,
) {
  return {
    linkedIssue: async () => linked,
    issueState: async () => (typeof state === "function" ? state() : state),
  };
}

/** The slot's width classes, which every view of the state must carry. */
const slotClasses = STATE_SLOT.split(" ");
const hasSlot = (element: Element) => slotClasses.every((name) => element.classList.contains(name));

describe("linked-issue card", () => {
  test("registers one context item with a card row and a banner segment", async () => {
    const app = await loadPluginApp(() => import("../src/app/app.tsx"));
    expect(app.threadContextItems).toHaveLength(1);
    const [item] = app.threadContextItems;
    expect(item).toMatchObject({ id: "linked-issue", banner: { title: "Linear issue" } });
    expect(item?.card).toEqual({ kind: "row", component: LinkedIssueRow });
    expect(item?.banner?.summary).toBe(LinkedIssueSummary);
    expect(item?.banner?.useVisible).toBe(useLinkedIssueVisible);
    // No other slot: nothing mounts for threads without a linked issue.
    expect(app.threadContextSegments).toHaveLength(0);
    expect(app.threadContextCardRows).toHaveLength(0);
  });

  test("a failed read keeps the last state marked stale, or says it is unavailable", async () => {
    renderSlot({ component: LinkedIssueRow }, props, {
      rpc: rpc(ISSUE, { ...STARTED, stale: true, error: "Could not reach Linear." }),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    await waitFor(() =>
      expect(screen.getByTestId("linear-issue-state").textContent).toBe("In Progress (stale)"),
    );
    cleanup();
    renderSlot({ component: LinkedIssueRow }, props, {
      rpc: rpc(ISSUE, { state: null, stale: false, error: "Linear is not installed in bb" }),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    const unavailable = await screen.findByText("State unavailable");
    expect(unavailable.getAttribute("title")).toBe("Linear is not installed in bb");
    expect(hasSlot(unavailable)).toBe(true);
  });

  test("an RPC that fails shows unavailable with a retry, never an endless placeholder", async () => {
    let calls = 0;
    const segment = renderSlot({ component: LinkedIssueSummary }, segmentProps, {
      rpc: rpc(ISSUE, async () => {
        calls += 1;
        if (calls === 1) throw new Error("bb server unreachable");
        return STARTED;
      }),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    const retry = await screen.findByTestId("linear-issue-state-retry");
    expect(screen.queryByTestId("linear-issue-state-loading")).toBeNull();
    expect(hasSlot(retry)).toBe(true);
    expect(retry.className).toContain("pointer-coarse:min-h-11");
    // A sibling of the issue button, never inside it.
    expect(screen.getByTestId("linear-issue-segment").contains(retry)).toBe(false);
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByTestId("linear-issue-state").textContent).toBe("In Progress"),
    );
    expect(segment.rpcCalls.filter((c) => c.method === "issueState").length).toBeGreaterThan(1);
  });

  test("Retry on an unread issue holds its place again until bb answers", async () => {
    localStorage.setItem("linear-agent:linked-threads", '["thr_1"]');
    const { read, retry } = failedRead();
    const slot = renderSlot({ component: LinkedIssueRow }, props, {
      rpc: { ...rpc(ISSUE), linkedIssue: read },
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    await retry(slot.container);
    expect(screen.getByLabelText("Loading the Linear issue")).toBeTruthy();
  });
});
