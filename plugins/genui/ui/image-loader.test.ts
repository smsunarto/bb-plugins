// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useImageLoader, useTextLoader, useVideoLoader } from "./useLoadedData";

const call = vi.fn();
const settings = { values: { webLookups: true } };
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => ({ call }),
  useSettings: () => settings,
}));

afterEach(() => vi.useRealTimers());

it("omits undefined RPC fields and shares only completed inline reads with the viewer", async () => {
  call.mockReset().mockImplementation(async (_: string, input: { intent?: string }) => ({
    ok: true,
    dataUrl: input.intent ?? "inline",
  }));
  const { result, unmount } = renderHook(() => useImageLoader("gallery"));
  const load = result.current;
  const url = "https://upload.wikimedia.org/wikipedia/commons/6/65/Tower.jpg";
  const [inline, viewer] = await Promise.all([load(url), load(url, "viewer-original")]);
  expect(call.mock.calls).toStrictEqual([
    ["web_image", { url }],
    ["web_image", { url, intent: "viewer-original" }],
  ]);
  expect(viewer).toEqual({ ok: true, url: "viewer-original" });
  expect(load.peek(url)).toEqual(inline);
  expect(await load(url, "viewer-original")).toEqual(inline);
  expect(call).toHaveBeenCalledTimes(2);
  load.forget(url);
  await load(url, "viewer-original");
  expect(load.peek(url)).toBeNull();
  unmount();
});

it("respects disabled web lookups in later blocks", async () => {
  const url = "https://example.org/one.jpg";
  const { result, rerender, unmount } = renderHook(
    (block: string) => useImageLoader({ threadId: "t" }, block),
    { initialProps: "a" },
  );
  call.mockReset().mockResolvedValue({ ok: true, dataUrl: "data:image/jpeg;base64,AA==" });
  expect((await result.current(url)).ok).toBe(true);
  call.mockResolvedValue({ ok: false, off: true, error: "off" });
  rerender("b");
  expect(result.current.peek(url)).toBeNull();
  expect(await result.current(url + "?other")).toMatchObject({ off: true });
  expect(await result.current(url)).toMatchObject({ off: true });
  settings.values.webLookups = false;
  try {
    rerender("a");
    expect(result.current.peek(url)).toMatchObject({ off: true });
    expect(await result.current(url)).toMatchObject({ off: true });
    expect(call).toHaveBeenCalledTimes(3);
  } finally {
    settings.values.webLookups = true;
  }
  rerender("a");
  expect((await result.current(url)).ok).toBe(true);
  unmount();
});

const SETTING_UP = { ok: false, pending: true, error: "still setting up" };
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

it("asks once per file while a checkout is set up, however often its blocks come and go", async () => {
  vi.useFakeTimers();
  call.mockReset().mockResolvedValue(SETTING_UP);
  const mount = (block: string) => {
    const hook = renderHook(() => useImageLoader({ threadId: "coming" }, block));
    void hook.result.current("shot.png");
    return hook;
  };
  const first = mount("a");
  const second = mount("b");
  await pass(10);
  expect(call).toHaveBeenCalledTimes(1);
  first.unmount();
  second.unmount();
  // Nothing waits for it any more: no timer is left.
  expect(vi.getTimerCount()).toBe(0);
  const again = mount("a");
  await pass(10);
  expect(call).toHaveBeenCalledTimes(2);
  await pass(4_000);
  expect(call).toHaveBeenCalledTimes(3);
  again.unmount();
  await pass(60_000);
  expect(call).toHaveBeenCalledTimes(3);
});

it("reads a file again when one block leaves as another takes its place", async () => {
  vi.useFakeTimers();
  call.mockReset().mockResolvedValue(SETTING_UP);
  const old = renderHook(() => useImageLoader({ threadId: "swap" }, "a"));
  void old.result.current("shot.png");
  await pass(10);
  old.unmount();
  const next = renderHook(() => useImageLoader({ threadId: "swap" }, "a"));
  const picture = next.result.current("shot.png");
  await pass(10);
  call.mockResolvedValue({ ok: true, dataUrl: "data:image/png;base64,AA==" });
  await pass(4_000);
  expect(await picture).toMatchObject({ ok: true });
  next.unmount();
});

it("waits for a video's checkout with no other file to read", async () => {
  vi.useFakeTimers();
  call.mockReset().mockResolvedValue(SETTING_UP);
  const { result, unmount } = renderHook(() => useVideoLoader({ threadId: "video" }));
  const video = result.current("clip.mp4");
  await pass(10);
  call.mockResolvedValue({ ok: true, url: "/clip", expiresAtMs: null, owned: false });
  await pass(4_000);
  expect(await video).toMatchObject({ ok: true, url: "/clip" });
  unmount();
});

it("lets go of a block once its read has settled, though the block stays", async () => {
  call.mockReset().mockResolvedValue({ ok: true, dataUrl: "data:image/png;base64,AA==" });
  const { result, unmount } = renderHook(() => useImageLoader({ threadId: "large" }, "a"));
  expect(await result.current("shot.png")).toMatchObject({ ok: true });
  // Leaving ends the block's own signal and nothing the finished read still held.
  const abort = vi.spyOn(AbortController.prototype, "abort");
  unmount();
  expect(abort).toHaveBeenCalledTimes(1);
  abort.mockRestore();
});

it("reads nothing for a block that is gone, such as the next path a file may be at", async () => {
  vi.useFakeTimers();
  call.mockReset().mockResolvedValue(SETTING_UP);
  const { result, unmount } = renderHook(() => useTextLoader({ threadId: "gone" }));
  const read = result.current;
  void read("a.ts");
  await pass(10);
  unmount();
  const next = read("src/a.ts");
  await pass(60_000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(await next).toMatchObject({ ok: false });
});
