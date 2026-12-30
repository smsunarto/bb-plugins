// @vitest-environment jsdom
import { Profiler } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Timer } from "./widgets";

let hidden = false;
beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
    hidden ? "hidden" : "visible",
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function visibility(next: boolean) {
  hidden = next;
  act(() => {
    document.dispatchEvent(new window.Event("visibilitychange"));
  });
}

function clock(seconds?: number) {
  const commit = vi.fn();
  const screen = render(
    <Profiler id="timer" onRender={commit}>
      <Timer props={seconds === undefined ? {} : { seconds }} />
    </Profiler>,
  );
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  click("Start");
  commit.mockClear();
  return { click, commit, text: () => screen.getByRole("timer").textContent };
}

const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

it("updates a stopwatch only on displayed seconds, including fractional seconds banked on pause", () => {
  const watch = clock();
  advance(599);
  expect(watch.commit).not.toHaveBeenCalled();
  watch.click("Pause");
  advance(5000);
  watch.click("Resume");
  advance(400);
  expect(watch.text()).toBe("00:00");
  advance(1);
  expect(watch.text()).toBe("00:01");
  visibility(true);
  watch.commit.mockClear();
  advance(11_000);
  expect(watch.commit).not.toHaveBeenCalled();
  visibility(false);
  expect(watch.text()).toBe("00:12");
});

it("keeps countdown progress smooth, stops hidden updates and finishes on return", () => {
  const countdown = clock(3);
  advance(200);
  expect(countdown.commit).toHaveBeenCalled();
  visibility(true);
  countdown.commit.mockClear();
  advance(5_000);
  expect(countdown.commit).not.toHaveBeenCalled();
  visibility(false);
  expect(countdown.text()).toContain("Done");
  countdown.click("Reset");
  expect(countdown.text()).toBe("00:03");
});
