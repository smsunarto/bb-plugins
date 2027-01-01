// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { useChunk } from "./useChunk";

afterEach(cleanup);

/** A loader whose every attempt the test ends. */
function loader() {
  const attempts: { resolve: (chunk: { name: string }) => void; reject: (error: Error) => void }[] =
    [];
  const load = () =>
    new Promise<{ name: string }>((resolve, reject) => attempts.push({ resolve, reject }));
  return { load, attempts };
}

it("keeps a chunk that loaded when an earlier attempt fails after it", async () => {
  const { load, attempts } = loader();
  const { result, rerender } = renderHook(({ isNeeded }) => useChunk(load, isNeeded), {
    initialProps: { isNeeded: true },
  });
  rerender({ isNeeded: false });
  rerender({ isNeeded: true });
  expect(attempts).toHaveLength(2);
  await act(async () => attempts[1]!.resolve({ name: "chunk" }));
  await act(async () => attempts[0]!.reject(new Error("offline")));
  expect(result.current).toMatchObject({ chunk: { name: "chunk" }, isFailed: false });
});

it("has a loaded chunk from the first render of the next mount", async () => {
  const { load, attempts } = loader();
  const first = renderHook(() => useChunk(load, true));
  await act(async () => attempts[0]!.resolve({ name: "chunk" }));
  first.unmount();
  const seen: unknown[] = [];
  renderHook(() => seen.push(useChunk(load, true).chunk));
  expect(seen[0]).toEqual({ name: "chunk" });
  expect(attempts).toHaveLength(1);
});

it("says it failed, and loads again on retry", async () => {
  const { load, attempts } = loader();
  const { result } = renderHook(() => useChunk(load, true));
  await act(async () => attempts[0]!.reject(new Error("offline")));
  expect(result.current.isFailed).toBe(true);
  act(() => result.current.retry());
  expect(result.current.isFailed).toBe(false);
  await act(async () => attempts[1]!.resolve({ name: "chunk" }));
  expect(result.current.chunk).toEqual({ name: "chunk" });
});
