// @vitest-environment jsdom
import { act, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { clientContract } from "../contract/client";
import { rpcContract } from "../contract/rpc";
import { readTags } from "../contract/tags";
import { useFixedRead, useLastGood } from "./reads";

const unmount: (() => void)[] = [];
afterEach(() => {
  for (const stop of unmount.splice(0)) stop();
  vi.useRealTimers();
});

function Shown({ id }: { id: string }) {
  const { data, error, isFetching, refetch } = useFixedRead("get_ui", { threadId: "thr_1", id });
  return (
    <>
      <output>{data === undefined ? (error?.message ?? "nothing") : JSON.stringify(data)}</output>
      <button type="button" disabled={isFetching} onClick={() => void refetch()}>
        Retry
      </button>
    </>
  );
}

function mount(get_ui: () => unknown) {
  const slot = renderSlot(
    { component: Shown } as never,
    { id: "a" } as never,
    { pluginId: "genui", rpc: { get_ui } } as never,
  );
  unmount.push(() => slot.lifecycle.unmount());
  return {
    text: () => slot.container.querySelector("output")?.textContent,
    retry: () => slot.container.querySelector("button")!.click(),
    leave: () => slot.lifecycle.rerender(<></>),
    show: (id = "a") => slot.lifecycle.rerender(<Shown id={id} />),
    invalidateAll: () => slot.behavior.experimental_invalidateRpc(null),
  };
}

it.each([
  ["an answer", { source: "x", language: "ui", order: 1 }],
  ["the answer that there is none", null],
])("asks once for %s, however late it is shown again", async (_, answer) => {
  const get_ui = vi.fn(async () => answer);
  const view = mount(get_ui);
  const text = JSON.stringify(answer);
  await waitFor(() => expect(view.text()).toBe(text));
  view.leave();
  // Past the two seconds bb takes an answer for fresh.
  vi.useFakeTimers({ now: Date.now() + 60_000 });
  view.show();
  expect(view.text()).toBe(text);
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  // Nor when bb reconnects, which has every other read asked again.
  await view.invalidateAll();
  expect(view.text()).toBe(text);
  expect(get_ui).toHaveBeenCalledTimes(1);
});

it("asks for another input at once", async () => {
  const get_ui = vi.fn(async (input?: unknown) => input);
  const view = mount(get_ui);
  await waitFor(() => expect(view.text()).toContain('"id":"a"'));
  view.show("b");
  await waitFor(() => expect(view.text()).toContain('"id":"b"'));
  expect(get_ui).toHaveBeenCalledTimes(2);
});

it("asks again after a failure on Retry, and once bb is back", async () => {
  for (const again of ["retry", "invalidateAll"] as const) {
    let broken = true;
    const view = mount(async () => {
      if (broken) throw new Error("offline");
      return null;
    });
    await waitFor(() => expect(view.text()).toBe("offline"));
    broken = false;
    await act(async () => view[again]());
    await waitFor(() => expect(view.text()).toBe("null"));
  }
});

it("keeps the last good answer in place of a failure, for a block that comes back too", async () => {
  type Answer = { ok: boolean; text: string };
  const Kept = ({ read, answer }: { read: string; answer?: Answer }) => (
    <output>{useLastGood(read, answer, ({ ok }) => ok)?.text ?? "nothing"}</output>
  );
  const slot = renderSlot({ component: Kept } as never, { read: "r" } as never, {} as never);
  unmount.push(() => slot.lifecycle.unmount());
  const show = (read: string, answer?: Answer) => {
    slot.lifecycle.rerender(<Kept read={read} answer={answer} />);
    return slot.container.textContent;
  };
  const failure = { ok: false, text: "offline" };
  expect(show("r")).toBe("nothing");
  expect(show("r", failure)).toBe("offline");
  expect(show("r", { ok: true, text: "files" })).toBe("files");
  expect(show("r", failure)).toBe("files");
  slot.lifecycle.rerender(<></>);
  expect(show("r", failure)).toBe("files");
  expect(show("another", failure)).toBe("offline");
});

it("gives the app the methods and tags of the server's contract", () => {
  for (const [name, method] of Object.entries(clientContract)) {
    const served = rpcContract[name as keyof typeof rpcContract];
    expect(served, name).toBeDefined();
    expect("tags" in served ? served.tags : undefined, name).toBe(method.tags);
  }
  for (const name of Object.keys(readTags)) expect(clientContract).toHaveProperty(name);
});
