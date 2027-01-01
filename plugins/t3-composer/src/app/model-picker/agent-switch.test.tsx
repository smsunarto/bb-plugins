// @vitest-environment jsdom
// The Daybreak switch's failed reads and presses, with BB's picker faked.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { Profiler, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { stubMatchMedia } from "../../../test-setup";
import { TraitsPicker } from "./TraitsPicker";

const driver = { read: vi.fn<() => Promise<boolean>>(), toggle: vi.fn<() => Promise<boolean>>() };
vi.mock("../bb/model-picker-driver", () => ({
  readBbSwitch: () => driver.read(),
  toggleBbSwitch: () => driver.toggle(),
}));

const effort = {
  options: ["low", "high"].map((id) => ({ id, label: id, isDefault: id === "low" })),
  current: "low",
  currentLabel: "low",
};
const daybreak = { id: "daybreak", label: "Daybreak" };
/** What a failed read says, which a failed press or pick can say too. */
const UNREAD = "BB's picker did not open";
const never = () => new Promise<boolean>(() => {});
/** The switch row's text at every commit, since a stale frame is gone before a query can run. */
let frames: string[] = [];
const row = () => document.querySelector("[data-t3-agent-switch-row]")?.textContent ?? "";
function Panel({ model }: { model: string }) {
  const [message, setMessage] = useState<string | null>(null);
  return (
    <TooltipProvider>
      <Profiler id="traits" onRender={() => frames.push(row())}>
        <TraitsPicker
          effort={effort}
          speed={null}
          daybreak={model === "no switch" ? null : (daybreak as never)}
          bbPicker={<span />}
          switchKey={model}
          onEffortChange={() => {}}
          onSpeedChange={() => {}}
          error={message}
          onError={setMessage}
        />
      </Profiler>
      <button onClick={() => setMessage("No such effort")}>Fail a pick</button>
      <button onClick={() => setMessage(UNREAD)}>Fail a pick alike</button>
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
  driver.read.mockReset().mockRejectedValue(new Error(UNREAD));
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
  expect(toolbar()).toBe(UNREAD);
  driver.read.mockImplementation(never);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await settle();
  expect(toolbar()).toBe("");
  expect(document.querySelector("[data-t3-agent-switch-row] .animate-pulse")).toBeTruthy();
});

it("shows a failure only for the model it was read for, and not after the panel closed", async () => {
  const view = render(<Panel model="first" />);
  const failOn = async (model: string) => {
    driver.read.mockRejectedValue(new Error(UNREAD));
    view.rerender(<Panel model={model} />);
    await settle();
    await screen.findByText("Couldn’t check");
    driver.read.mockImplementation(never);
    frames = [];
  };
  const switchTo = async (model: string) => {
    view.rerender(<Panel model={model} />);
    await settle();
    expect(row()).toBe(model === "no switch" ? "" : "Daybreak");
    expect(frames.join()).not.toContain("Couldn’t check");
  };
  await press(pill());
  await failOn("first");
  await switchTo("second");
  await switchTo("first");
  // This model reads nothing, so only the change itself takes the failure down.
  await failOn("third");
  await switchTo("no switch");
  await switchTo("third");

  await failOn("fourth");
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await settle();
  expect(row()).toBe("");
  expect(toolbar()).toBe("");
  frames = [];
  await press(pill());
  expect(row()).toBe("Daybreak");
  expect(frames.join()).not.toContain("Couldn’t check");
});

it.each(
  ["Retry", "a model change", "closing the panel", "a successful press"].flatMap((end) => [
    [end, "Fail a pick", "No such effort"],
    [end, "Fail a pick alike", UNREAD],
  ]),
)("takes down no later message when a read succeeds after %s: %s", async (end, fail, message) => {
  const model = `ends with ${end}, ${fail}`;
  let answer!: (on: boolean) => void;
  const held = () => new Promise<boolean>((resolve) => (answer = resolve));
  // A press needs a value already read, which a later read then fails to confirm.
  if (end === "a successful press") driver.read.mockResolvedValueOnce(false);
  const view = render(<Panel model={model} />);
  await press(pill());
  if (end === "a successful press") {
    driver.toggle.mockResolvedValue(true);
    fireEvent.click(await screen.findByRole("switch"));
    await settle(3000);
  }
  await waitFor(() => expect(toolbar()).toBe(UNREAD));
  driver.read.mockImplementation(held);
  if (end === "Retry") fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  if (end === "a model change") view.rerender(<Panel model={`${model}, next`} />);
  if (end === "closing the panel")
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  if (end === "a successful press") fireEvent.click(screen.getByRole("switch"));
  await settle();
  expect(toolbar()).toBe("");
  fireEvent.click(screen.getByText(fail!));
  if (end === "closing the panel") await press(pill());
  await settle(3000);
  await act(async () => answer(true));
  expect(screen.getByRole("switch", { checked: true })).toBeTruthy();
  expect(toolbar()).toBe(message);
});

it("keeps another pick's message when Retry is pressed", async () => {
  render(<Panel model="replaced" />);
  await press(pill());
  await screen.findByText("Couldn’t check");
  fireEvent.click(screen.getByText("Fail a pick"));
  driver.read.mockImplementation(never);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await settle();
  expect(screen.queryByText("Couldn’t check")).toBeNull();
  expect(toolbar()).toBe("No such effort");
});

it("keeps the message of a press that failed as the read before it did", async () => {
  driver.read.mockResolvedValueOnce(false);
  render(<Panel model="alike" />);
  await press(pill());
  driver.toggle.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error(UNREAD));
  fireEvent.click(await screen.findByRole("switch"));
  await settle(3000);
  expect(toolbar()).toBe(UNREAD);
  fireEvent.click(screen.getByRole("switch"));
  await settle();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await settle();
  expect(row()).toBe("");
  expect(toolbar()).toBe(UNREAD);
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
