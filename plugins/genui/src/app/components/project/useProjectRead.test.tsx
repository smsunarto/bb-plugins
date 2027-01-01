// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { POLL_START_MS } from "./project-logic";
import { useProjectRead } from "./useProjectRead";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const INPUT = { ids: ["genui"] };
const always = () => true;

function Live({ visible }: { visible: boolean }) {
  const { query } = useProjectRead("project_plugins", INPUT, { visible, live: always });
  return <output>{query.status === "ready" ? JSON.stringify(query.answer) : query.status}</output>;
}

async function mount() {
  let answers = 0;
  const read = vi.fn(async () => ({ ok: true, plugins: [], takenAt: ++answers }));
  const slot = renderSlot(
    { component: Live } as never,
    { visible: true } as never,
    { pluginId: "genui", rpc: { project_plugins: read } } as never,
  );
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  await wait(0);
  return {
    read,
    wait,
    text: () => slot.container.textContent,
    connection: (state: "connected" | "reconnecting") =>
      slot.behavior.setRealtimeConnectionState(state),
    show: (visible: boolean) => slot.lifecycle.rerender(<Live visible={visible} />),
  };
}

it("asks again while what it shows is moving, but not off screen", async () => {
  const view = await mount();
  expect(view.read).toHaveBeenCalledTimes(1);
  await view.wait(POLL_START_MS);
  expect(view.read).toHaveBeenCalledTimes(2);
  view.show(false);
  await view.wait(10 * 60_000);
  expect(view.read).toHaveBeenCalledTimes(2);
});

it("stops asking while the page has lost bb, keeps the answer, and goes on once it is back", async () => {
  const view = await mount();
  const shown = view.text();
  await view.connection("reconnecting");
  await view.wait(10 * 60_000);
  expect(view.read).toHaveBeenCalledTimes(1);
  expect(view.text()).toBe(shown);
  await view.connection("connected");
  await view.wait(POLL_START_MS);
  expect(view.read.mock.calls.length).toBeGreaterThan(1);
  expect(view.text()).not.toBe(shown);
});
