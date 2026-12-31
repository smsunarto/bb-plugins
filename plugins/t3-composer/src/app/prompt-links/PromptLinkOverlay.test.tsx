// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { emitIncomingPromptLink, takePromptLinks } from "./events";
import { PromptLinkOverlay } from "./PromptLinkOverlay";
import { parsePromptLinkUrl } from "../../core/prompt-link-url";

const { showErrorToast, loads } = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  loads: { count: 0 },
}));
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_showErrorToast: showErrorToast,
}));
// Stands in for a file that cannot be loaded.
vi.mock("./PromptLinkDialog", () => ({
  get default() {
    loads.count += 1;
    throw new Error("offline");
  },
}));

const turns = (ms: number) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  takePromptLinks();
  showErrorToast.mockClear();
  loads.count = 0;
});

it.each(["stays", "unmounts"])("tries three times while it %s", async (fate) => {
  await import("./PromptLinkDialog");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  emitIncomingPromptLink(parsePromptLinkUrl("https://bb.local/#bb-prompt?prompt=Fix+it")!);
  const { unmount } = render(<PromptLinkOverlay />);
  await turns(0);
  expect(loads.count).toBe(1);
  if (fate === "unmounts") unmount();
  await turns(2_000);
  await turns(2_000);
  expect(loads.count).toBe(fate === "stays" ? 3 : 1);
  expect(showErrorToast).toHaveBeenCalledTimes(fate === "stays" ? 1 : 0);
  // Links that nobody took still wait for the next overlay.
  expect(takePromptLinks()).toHaveLength(fate === "stays" ? 0 : 1);
});
