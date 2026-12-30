// @vitest-environment jsdom
/**
 * Phase 5: the linked-issue card (src/app/linked-issue.tsx). A thread with no
 * linked issue shows nothing and reserves no space; a linked one shows its
 * identifier and title at once, holds the state's place with a placeholder
 * until Linear answers, then shows the state, or the last one marked stale,
 * or that it is unavailable. Clicking opens bb's URL for the issue.
 */
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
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

  test("a thread with no linked issue renders nothing and is not visible", async () => {
    const row = renderSlot({ component: LinkedIssueRow }, props, {
      rpc: rpc(null),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    await waitFor(() => expect(row.rpcCalls.map((c) => c.method)).toContain("linkedIssue"));
    await act(async () => {});
    expect(row.container.innerHTML).toBe("");
    // Only the link read runs; the state is never asked from Linear.
    expect(row.rpcCalls.map((c) => c.method)).toEqual(["linkedIssue"]);

    function Probe() {
      return <output data-testid="visible">{String(useLinkedIssueVisible(props))}</output>;
    }
    const probe = renderSlot(
      { component: Probe },
      {},
      {
        rpc: rpc(null),
        experimental_rpcContract: contract,
        pluginId: "linear-agent",
      },
    );
    await waitFor(() => expect(probe.rpcCalls).toHaveLength(1));
    await act(async () => {});
    expect(screen.getByTestId("visible").textContent).toBe("false");
  });

  test("a linked thread shows the issue at once, a placeholder for the state, then the state", async () => {
    let answer!: (read: IssueStateRead) => void;
    const held = new Promise<IssueStateRead>((resolve) => {
      answer = resolve;
    });
    const row = renderSlot({ component: LinkedIssueRow }, props, {
      rpc: rpc(ISSUE, held),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    await screen.findByText("ENG-42");
    expect(screen.getByText(ISSUE.title!, { exact: false })).toBeTruthy();
    const loading = screen.getByTestId("linear-issue-state-loading");
    expect(hasSlot(loading.parentElement!)).toBe(true);
    await act(async () => answer(STARTED));
    await screen.findByText("In Progress");
    expect(hasSlot(screen.getByTestId("linear-issue-state"))).toBe(true);
    expect(screen.queryByTestId("linear-issue-state-loading")).toBeNull();
    // The label truncates on one line; the full text is the tooltip.
    const label = screen.getByText("ENG-42").parentElement!;
    expect(label.className).toContain("truncate");
    expect(row.container.querySelector("[title]")?.getAttribute("title")).toContain(ISSUE.title);
    fireEvent.click(screen.getByText("ENG-42"));
    expect(row.navigateCalls).toContainEqual(
      expect.objectContaining({ method: "openUrl", url: ISSUE.url }),
    );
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

  test("a refresh that fails keeps the last state, marked stale in the label and the tooltip", async () => {
    let calls = 0;
    const row = renderSlot({ component: LinkedIssueRow }, props, {
      rpc: rpc(ISSUE, async () => {
        calls += 1;
        if (calls > 1) throw new Error("bb server unreachable");
        return STARTED;
      }),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    await waitFor(() =>
      expect(screen.getByTestId("linear-issue-state").textContent).toBe("In Progress"),
    );
    await row.experimental_invalidateRpc(["linked:thr_1"]);
    await waitFor(() =>
      expect(screen.getByTestId("linear-issue-state").textContent).toBe("In Progress (stale)"),
    );
    const state = screen.getByTestId("linear-issue-state");
    expect(state.getAttribute("title")).toMatch(/^Last known state; .*bb server unreachable/);
    // Seen within the slot's width: a hollow dot and a dimmed name, the suffix for screen readers.
    expect(state.hasAttribute("data-stale")).toBe(true);
    const dot = state.querySelector("[data-slot=status-dot]")!;
    expect(dot.className).toContain("bg-transparent");
    expect(dot.className).not.toContain("bg-warning");
    expect(state.querySelector(".sr-only")?.textContent).toBe(" (stale)");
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

  test("the banner segment shows the title, and is 44 px tall wherever the pointer is coarse", async () => {
    const segment = renderSlot({ component: LinkedIssueSummary }, segmentProps, {
      rpc: rpc(ISSUE),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    const button = await screen.findByTestId("linear-issue-segment");
    await waitFor(() =>
      expect(screen.getByTestId("linear-issue-state").textContent).toBe("In Progress"),
    );
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("aria-label")).toBe(`${ISSUE.identifier} ${ISSUE.title}`);
    expect(button.className).toContain("max-md:min-h-11");
    expect(button.className).toContain("pointer-coarse:min-h-11");
    expect(button.className).not.toContain("max-md:pointer-coarse");
    expect(button.className).toContain("whitespace-nowrap");
    // The title shows at every width and truncates; nothing hides it on phones.
    const title = screen.getByTestId("linear-issue-title");
    expect(title.textContent).toBe(ISSUE.title);
    expect(title.className).toContain("truncate");
    expect(title.className).not.toMatch(/hidden/);
    // Below md the state is its dot only; its name is the button's description and tooltip.
    const state = screen.getByTestId("linear-issue-state");
    expect(state.querySelector(".truncate")?.className).toContain("max-md:hidden");
    expect(hasSlot(state)).toBe(true);
    expect(state.className).toContain("max-md:w-[2.375rem]");
    const described = button.getAttribute("aria-describedby")!;
    expect(document.getElementById(described)?.textContent).toBe("In Progress");
    expect(button.getAttribute("title")).toContain("In Progress");
    fireEvent.click(button);
    expect(segment.navigateCalls).toContainEqual(
      expect.objectContaining({ method: "openUrl", url: ISSUE.url }),
    );
  });

  test("a thread Linear started holds the row's place until its issue is read", async () => {
    const threads = {
      thr_1: {
        status: "ready" as const,
        thread: {
          ...makeThreadResponse({ id: "thr_1", originPluginId: "linear-agent" }),
          workEnvironmentIds: [],
        },
      },
    };
    const waiting = await mountUnanswered(renderSlot, { component: LinkedIssueRow }, props, {
      pluginId: "linear-agent",
      experimental_rpcContract: contract,
      threads,
    });
    expect(waiting.container.querySelector(".animate-pulse")).not.toBeNull();
    cleanup();

    // Any other thread shows nothing, since most have no issue to wait for.
    const other = await mountUnanswered(renderSlot, { component: LinkedIssueRow }, props, {
      pluginId: "linear-agent",
      experimental_rpcContract: contract,
    });
    expect(other.container.innerHTML).toBe("");
    cleanup();

    let fail = true;
    renderSlot({ component: LinkedIssueRow }, props, {
      rpc: {
        ...rpc(ISSUE),
        linkedIssue: async () => {
          if (fail) throw new Error("bb server unreachable");
          return ISSUE;
        },
      },
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
      threads,
    });
    await screen.findByText("Linear issue unavailable");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /Linear issue unavailable/ }));
    await screen.findByText("ENG-42");
  });

  test("a thread seen with an issue holds the row's place on its next visit", async () => {
    const options = { experimental_rpcContract: contract, pluginId: "linear-agent" };
    renderSlot({ component: LinkedIssueRow }, props, { ...options, rpc: rpc(ISSUE) });
    await screen.findByText("ENG-42");
    cleanup();
    await mountUnanswered(renderSlot, { component: LinkedIssueRow }, props, options);
    expect(screen.getByLabelText("Loading the Linear issue")).toBeTruthy();
    cleanup();

    // Once bb says the issue is gone, the next visit expects none.
    const gone = renderSlot({ component: LinkedIssueRow }, props, { ...options, rpc: rpc(null) });
    await waitFor(() => expect(gone.container.innerHTML).toBe(""));
    cleanup();
    const next = await mountUnanswered(renderSlot, { component: LinkedIssueRow }, props, options);
    expect(next.container.innerHTML).toBe("");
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

  test("the list of linked threads is read for an unread issue and once its answer is in", async () => {
    const reads = vi.spyOn(Storage.prototype, "getItem");
    const slot = renderSlot({ component: LinkedIssueRow }, props, {
      rpc: rpc(ISSUE),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    await screen.findByText("ENG-42");
    const listReads = () =>
      reads.mock.calls.filter(([key]) => key === "linear-agent:linked-threads").length;
    const settled = listReads();
    expect(settled).toBeLessThanOrEqual(2);
    await act(async () => slot.lifecycle.rerender(<LinkedIssueRow {...props} />));
    expect(listReads()).toBe(settled);
    reads.mockRestore();
  });

  test("retrying an unavailable state shows the placeholder while Linear is asked again", async () => {
    const unavailable = { state: null, stale: false, error: "Could not reach Linear." };
    let read: () => Promise<IssueStateRead> = async () => unavailable;
    renderSlot({ component: LinkedIssueRow }, props, {
      rpc: rpc(ISSUE, () => read()),
      experimental_rpcContract: contract,
      pluginId: "linear-agent",
    });
    await screen.findByText("State unavailable");
    read = () => new Promise(() => {});
    fireEvent.click(screen.getByTestId("linear-issue-state-retry"));
    expect(await screen.findByTestId("linear-issue-state-loading")).toBeTruthy();
    expect(screen.queryByText("State unavailable")).toBeNull();
  });
});
