// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useImageLoader } from "./useLoadedData";

const call = vi.fn(async (_: string, input: { intent?: string }) => ({
  ok: true,
  dataUrl: input.intent ?? "inline",
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({ useRpc: () => ({ call }) }));

it("omits undefined RPC fields and shares only completed inline reads with the viewer", async () => {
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
