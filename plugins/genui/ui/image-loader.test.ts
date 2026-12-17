// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useImageLoader } from "./useLoadedData";

const call = vi.fn();
const settings = { values: { webLookups: true } };
vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => ({ call }),
  useSettings: () => settings,
}));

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
