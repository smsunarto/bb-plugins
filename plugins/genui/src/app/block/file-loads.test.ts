// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { compile, dataKey } from "../../core/language";
import { useLoadedData } from "./useLoadedData";

const rpc = { call: vi.fn() };
vi.mock("@get-bb/plugin-sdk/app", () => ({ useRpc: () => rpc }));
const spec = (paths: string[]) =>
  compile(paths.map((path) => `Text(Load("${path}"))`).join("\n")).program!;
const key = (path: string) => dataKey({ path, raw: false });

it("bounds reads, releases each answer, and leaves room for thread storage when a checkout stalls", async () => {
  const files = Array.from({ length: 24 }, (_, i) => `${i}.txt`);
  const storage = "$BB_THREAD_STORAGE/note.txt";
  const program = spec([...files, storage]);
  const pending = new Map<string, () => void>();
  rpc.call
    .mockReset()
    .mockImplementation(
      (_, { path }: { path: string }) =>
        new Promise((resolve) => pending.set(path, () => resolve({ ok: true, value: path }))),
    );
  const { result, unmount } = renderHook(() => useLoadedData({ threadId: "busy" }, program));
  expect(pending.has(storage)).toBe(true);
  expect(pending.size).toBe(9);
  await act(async () => {
    pending.get(storage)!();
    pending.get("1.txt")!();
  });
  expect(result.current.get(key(storage))).toEqual({ ok: true, value: storage });
  expect(result.current.has(key("0.txt"))).toBe(false);
  expect(pending.has("8.txt")).toBe(true);
  unmount();
  await act(async () => {
    for (const answer of pending.values()) answer();
  });
  expect(rpc.call).toHaveBeenCalledTimes(10);
});

it("starts each thread at its own cached files and drops stale completions", async () => {
  const program = spec(["first.txt", "second.txt"]);
  const held = new Map<string, () => void>();
  rpc.call
    .mockReset()
    .mockImplementation(
      (_, { threadId, path }: { threadId: string; path: string }) =>
        new Promise((resolve) =>
          held.set(threadId + path, () => resolve({ ok: true, value: threadId })),
        ),
    );
  const { result, rerender, unmount } = renderHook(
    (threadId: string) => useLoadedData({ threadId }, program),
    { initialProps: "a" },
  );
  await act(async () => held.get("afirst.txt")!());
  expect(result.current.get(key("first.txt"))).toMatchObject({ value: "a" });
  rerender("b");
  expect(result.current.size).toBe(0);
  await act(async () => {
    held.get("bfirst.txt")!();
    held.get("bsecond.txt")!();
    held.get("asecond.txt")!();
  });
  expect([...result.current.values()]).toEqual([
    { ok: true, value: "b" },
    { ok: true, value: "b" },
  ]);
  unmount();
  const warm = renderHook(() => useLoadedData({ threadId: "b" }, program));
  expect(warm.result.current.size).toBe(2);
  expect(rpc.call).toHaveBeenCalledTimes(4);
  warm.unmount();
});

it("limits cached text by size while keeping the active block and newest files intact", async () => {
  const paths = Array.from({ length: 9 }, (_, index) => `large-${index}.txt`);
  const program = spec(paths);
  const text = "a".repeat(2 * 1024 * 1024);
  rpc.call.mockReset().mockResolvedValue({ ok: true, value: text });
  const read = () => useLoadedData({ threadId: "large" }, program);
  const first = renderHook(read);
  await act(async () => {});
  expect(first.result.current.size).toBe(9);
  first.unmount();
  rpc.call.mockClear();
  const again = renderHook(read);
  expect(again.result.current.size).toBe(8);
  expect(rpc.call).toHaveBeenCalledTimes(1);
  expect(rpc.call.mock.calls[0]?.[1].path).toBe("large-0.txt");
  await act(async () => {});
  expect(again.result.current.size).toBe(9);
  again.unmount();
});
