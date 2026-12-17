// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useImageLoader } from "./useLoadedData";

const call = vi.fn(async (_: string, input: { intent?: string }) => ({
  ok: true,
  dataUrl: input.intent ?? "inline",
}));
vi.mock("@get-bb/plugin-sdk/app", () => ({ useRpc: () => ({ call }) }));

it("keeps pending and warm originals separate from inline images", async () => {
  const { result, unmount } = renderHook(() => useImageLoader("gallery"));
  const load = result.current;
  const url = "https://upload.wikimedia.org/wikipedia/commons/6/65/Tower.jpg";
  await Promise.all([load(url), load(url, "viewer-original")]);
  expect(load.peek(url)).toEqual({ ok: true, url: "inline" });
  expect(load.peek(url, "viewer-original")).toEqual({ ok: true, url: "viewer-original" });
  load.forget(url);
  expect(load.peek(url)).toBeNull();
  expect(await load(url, "viewer-original")).toEqual({ ok: true, url: "viewer-original" });
  expect(call).toHaveBeenCalledTimes(2);
  unmount();
});
