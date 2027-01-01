// @vitest-environment jsdom
// The Daybreak switch's failed reads and presses, with BB's picker faked.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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
