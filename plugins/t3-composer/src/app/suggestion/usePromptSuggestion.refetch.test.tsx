// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  PROMPT_SUGGESTIONS_SETTING_KEY,
  type PromptSuggestion,
} from "../../contract/prompt-suggestion";

const cachedSuggestion: PromptSuggestion = {
  threadId: "thr-1",
  turnKey: "6",
  text: "run the tests",
};

const queryState = {
  data: { suggestion: cachedSuggestion as PromptSuggestion | null },
  isFetching: false,
  refetch: vi.fn<() => Promise<void>>(async () => {}),
};

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useSettings: () => ({ values: { [PROMPT_SUGGESTIONS_SETTING_KEY]: true } }),
  experimental_useRpcQuery: () => queryState,
}));

import { resetDismissedPromptSuggestionsForTest, usePromptSuggestion } from "./usePromptSuggestion";

function Probe({ threadId, isRunning }: { threadId: string; isRunning: boolean }) {
  const { suggestion } = usePromptSuggestion({
    threadId,
    isRunning,
    isSubmitting: false,
    inputLocked: false,
    isDraftEmpty: true,
    hasAttachments: false,
    hasPendingUploads: false,
    isVoiceActive: false,
    isDisabled: false,
  });
  return createElement("div", { "data-suggestion": "" }, suggestion ?? "");
}

describe("usePromptSuggestion production refetch wiring", () => {
  beforeEach(() => {
    resetDismissedPromptSuggestionsForTest();
    queryState.data = { suggestion: cachedSuggestion };
    queryState.isFetching = false;
    queryState.refetch = vi.fn<() => Promise<void>>(async () => {});
  });

  afterEach(() => {
    cleanup();
  });

  it("calls query.refetch when cached data is fresh on mount and on running->idle, and handles rejections cleanly", async () => {
    let releaseMount!: () => void;
    queryState.refetch = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseMount = resolve;
        }),
    );

    const rendered = render(createElement(Probe, { threadId: "thr-1", isRunning: false }));
    const text = () => rendered.container.querySelector("[data-suggestion]")?.textContent ?? "";

    // Cached data stays hidden while the wired query.refetch() is in flight.
    expect(text()).toBe("");
    expect(queryState.refetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseMount();
    });
    await waitFor(() => {
      expect(text()).toBe("run the tests");
    });

    // Rejecting refetch on running->idle must not cause an unhandled rejection and must still settle.
    queryState.refetch = vi.fn(async () => {
      throw new Error("network hiccup");
    });
    rendered.rerender(createElement(Probe, { threadId: "thr-1", isRunning: true }));
    rendered.rerender(createElement(Probe, { threadId: "thr-1", isRunning: false }));

    await waitFor(() => {
      expect(queryState.refetch).toHaveBeenCalledTimes(1);
      expect(text()).toBe("run the tests");
    });
  });
});
