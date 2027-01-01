// @vitest-environment jsdom
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { mountUnanswered } from "@bb-plugins/testing/unanswered";
import { FooterIcon } from "../src/app/footer-icon.tsx";
import { Panel } from "../src/app/panel.tsx";
import { queryClient } from "../src/app/query.tsx";
import type { View } from "../src/shared/contract.ts";

const panel = { component: Panel };

const view = (more: Partial<View> = {}): View => ({
  state: "asleep",
  use: "idle",
  sleepsAt: null,
  problem: null,
  ...more,
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const settle = () =>
  act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

/** The panel and the icon, with bb answering each method in turn. Returns the methods asked. */
async function show(answer: (method: string) => unknown) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const method = url.split("/").at(-1)!;
    asked.push(method);
    return Response.json(await answer(method));
  });
  renderSlot(panel, {}, { pluginId: "dev-cloud" });
  const icon = render(<FooterIcon />).container.querySelector("[data-dev-cloud]")!;
  await settle();
  return { asked, icon };
}
const wakeButton = () => screen.queryByRole("button", { name: "Wake" });

describe("the footer panel", () => {
  test("claims nothing before bb answers", async () => {
    const slot = await mountUnanswered(renderSlot, panel, {});
    expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
    expect(slot.container.querySelector("button")).toBeNull();
  });

  const problem = (doing: "wake" | "sleep" | "check") => ({ doing, message: "No quota" });
  test.each<[string, string, Partial<View>]>([
    ["Asleep", "asleep", {}],
    ["Waking up…", "waking", { state: "waking" }],
    ["Awake · a thread is running", "awake", { state: "awake", use: "threads" }],
    ["Awake · background work is running", "awake", { state: "awake", use: "background" }],
    ["Awake · couldn’t check its threads", "awake", { state: "awake", use: "unread" }],
    ["Going to sleep…", "sleeping", { state: "sleeping" }],
    ["On, but not connected to bb", "problem", { state: "unreachable" }],
    ["Couldn’t wake it: No quota", "problem", { problem: problem("wake") }],
    ["Couldn’t shut it down: No quota", "problem", { state: "awake", problem: problem("sleep") }],
    ["Couldn’t check: No quota", "problem", { state: "unknown", problem: problem("check") }],
  ])("says %s", async (words, mark, more) => {
    const { icon } = await show(() => ({ ok: true, result: view(more) }));
    expect(screen.getByText(words)).toBeTruthy();
    expect(icon.getAttribute("data-dev-cloud")).toBe(mark);
    expect(wakeButton() !== null).toBe((more.state ?? "asleep") === "asleep");
  });

  test("says when it goes to sleep", async () => {
    const sleepsAt = new Date(2027, 0, 1, 15, 40).getTime();
    await show(() => ({ ok: true, result: view({ state: "awake", sleepsAt }) }));
    expect(screen.getByText(/^Awake · sleeps at .*40/)).toBeTruthy();
  });

  test("asks again when the window comes back into view", async () => {
    let state: View["state"] = "asleep";
    vi.useFakeTimers({ toFake: ["Date"] });
    await show(() => ({ ok: true, result: view({ state }) }));
    state = "awake";
    vi.setSystemTime(Date.now() + 10_000);
    act(() => void window.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(screen.getByText("Awake")).toBeTruthy();
  });

  test("turns to waking at the press, for the icon too, and then does as bb says", async () => {
    let answer: (reply: object) => void = () => {};
    const { icon, asked } = await show((method) =>
      method === "wake"
        ? new Promise((resolve) => (answer = resolve))
        : { ok: true, result: view() },
    );
    fireEvent.click(wakeButton()!);
    await settle();
    expect(screen.getByText("Waking up…")).toBeTruthy();
    expect(icon.getAttribute("data-dev-cloud")).toBe("waking");
    expect(wakeButton()).toBeNull();
    answer({ ok: false, error: { message: "database is locked" } });
    await settle();
    expect(screen.getByText("Couldn’t wake it: database is locked")).toBeTruthy();
    expect(wakeButton()).not.toBeNull();
    expect(asked.filter((method) => method === "wake")).toHaveLength(1);
  });
});
