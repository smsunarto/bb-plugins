// @vitest-environment jsdom
// The Daybreak switch's failed reads and presses, with BB's picker faked.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubMatchMedia } from "../../test-setup";
import { TraitsPicker } from "./TraitsPicker";

const driver = { read: vi.fn<() => Promise<boolean>>(), toggle: vi.fn<() => Promise<boolean>>() };
vi.mock("./bb-picker-driver", () => ({
  readBbSwitch: () => driver.read(),
  toggleBbSwitch: () => driver.toggle(),
}));

const daybreak = { id: "daybreak", label: "Daybreak" };
const never = () => new Promise<boolean>(() => {});
function Panel({ model }: { model: string }) {
  const [message, setMessage] = useState<string | null>(null);
  return (
    <TooltipProvider>
      <TraitsPicker
        effort={null}
        speed={null}
        daybreak={daybreak as never}
        bbPicker={<span />}
        switchKey={model}
        onEffortChange={() => {}}
        onSpeedChange={() => {}}
        onError={setMessage}
      />
      <output data-testid="toolbar">{message}</output>
    </TooltipProvider>
  );
}
const toolbar = () => screen.getByTestId("toolbar").textContent;
const pill = () => document.querySelector<HTMLElement>("[data-t3-traits-trigger]")!;
const settle = (ms = 30) => act(async () => vi.advanceTimersByTimeAsync(ms));
async function press(element: HTMLElement) {
  fireEvent.pointerDown(element, { button: 0, ctrlKey: false, pointerType: "mouse" });
  await settle();
}

beforeEach(() => {
  window.PointerEvent ??= class extends MouseEvent {} as typeof PointerEvent;
  stubMatchMedia(() => false);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  driver.read.mockReset().mockRejectedValue(new Error("BB's picker did not open"));
  driver.toggle.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("takes the toolbar's message down too when Retry is pressed", async () => {
  render(<Panel model="retry" />);
  await press(pill());
  await screen.findByText("Couldn’t check");
  expect(toolbar()).toBe("BB's picker did not open");
  driver.read.mockImplementation(never);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await settle();
  expect(toolbar()).toBe("");
  expect(document.querySelector("[data-t3-agent-switch-row] .animate-pulse")).toBeTruthy();
});

it("shows a failure only for the model it was read for, and not after the panel closed", async () => {
  // Reads the records, since a stale frame is gone by the time anything can query it.
  const drawn: (string | null)[] = [];
  const watch = new MutationObserver((records) => {
    for (const { addedNodes, removedNodes } of records)
      for (const node of [...addedNodes, ...removedNodes]) drawn.push(node.textContent);
  });
  const view = render(<Panel model="first" />);
  await press(pill());
  await screen.findByText("Couldn’t check");
  driver.read.mockImplementation(never);
  view.rerender(<Panel model="second" />);
  expect(screen.queryByText("Couldn’t check")).toBeNull();
  await settle();
  view.rerender(<Panel model="first" />);
  expect(screen.queryByText("Couldn’t check")).toBeNull();
  await settle();
  driver.read.mockRejectedValue(new Error("again"));
  view.rerender(<Panel model="third" />);
  await settle();
  await screen.findByText("Couldn’t check");
  driver.read.mockImplementation(never);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await settle();
  expect(screen.queryByText("Daybreak", { selector: "label *" })).toBeNull();
  watch.observe(document.body, { childList: true, subtree: true });
  await press(pill());
  watch.disconnect();
  expect(screen.getByText("Daybreak", { selector: "label *" })).toBeTruthy();
  expect(drawn.join()).toContain("Daybreak");
  expect(drawn.join()).not.toContain("Couldn’t check");
});

it("keeps the message of a press that failed when BB's picker is read again by itself", async () => {
  driver.read.mockResolvedValue(false);
  render(<Panel model="press" />);
  await press(pill());
  driver.toggle.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("BB said no"));
  fireEvent.click(await screen.findByRole("switch"));
  await screen.findByRole("switch", { checked: true });
  await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-busy")).toBeNull());
  fireEvent.click(screen.getByRole("switch"));
  await waitFor(() => expect(toolbar()).toBe("BB said no"));
  const reads = driver.read.mock.calls.length;
  await settle(3000);
  expect(driver.read.mock.calls.length).toBeGreaterThan(reads);
  expect(toolbar()).toBe("BB said no");
});
