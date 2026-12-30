import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readThreadId } from "../src/host/thread-id.ts";

const SECRET = "sk-live-0123456789-do-not-leak";
const uid = process.getuid!();

/** Every buffer the reader hands to the system, to see what is left in it afterwards. */
const { buffers, hook } = vi.hoisted(() => ({
  buffers: new Set<Buffer>(),
  hook: { afterRead: null as (() => void) | null },
}));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof fs>();
  return {
    ...real,
    readSync: (file: number, into: Buffer, ...rest: [number, number, null]) => {
      buffers.add(into);
      const count = real.readSync(file, into, ...rest);
      hook.afterRead?.();
      return count;
    },
  };
});

const folder = fs.mkdtempSync(join(tmpdir(), "machines-environ-"));
const file = join(folder, "environ");
const environ = (...variables: string[]) => {
  fs.writeFileSync(file, variables.map((variable) => `${variable}\0`).join(""));
  return file;
};
const isWiped = () => [...buffers].every((buffer) => buffer.every((byte) => byte === 0));
afterEach(() => {
  hook.afterRead = null;
  // Whatever a test did, nothing of any environment is left in memory the reader owns.
  expect(isWiped()).toBe(true);
});

describe("the thread a process carries", () => {
  test("comes alone: the secrets beside it stay behind", () => {
    const path = environ(`API_KEY=${SECRET}`, "BB_THREAD_ID=thr_abc123", `TOKEN=${SECRET}`);
    let sawSecret = false;
    hook.afterRead = () => {
      sawSecret ||= [...buffers].some((buffer) => buffer.includes(SECRET));
    };
    expect(readThreadId(path, uid)).toBe("thr_abc123");
    // The check above would prove nothing had the secret never been in there.
    expect(sawSecret).toBe(true);
  });

  test("is found first, last and past the first 64 KB", () => {
    expect(readThreadId(environ("BB_THREAD_ID=thr_a", "B=1"), uid)).toBe("thr_a");
    expect(readThreadId(environ("B=1", "BB_THREAD_ID=thr_z"), uid)).toBe("thr_z");
    expect(readThreadId(environ(`A=${"x".repeat(90_000)}`, "BB_THREAD_ID=thr_far"), uid)).toBe(
      "thr_far",
    );
  });

  test.each([
    ["another variable that ends the same", ["MY_BB_THREAD_ID=thr_no"]],
    ["the name inside a value", ["NOTE=BB_THREAD_ID=thr_no"]],
    ["a secret in its place", [`BB_THREAD_ID=${SECRET}`]],
    ["an id with more behind it", [`BB_THREAD_ID=thr_a ${SECRET}`]],
    ["a longer text than any id", [`BB_THREAD_ID=thr_${"a".repeat(500)}`]],
    ["no value", ["BB_THREAD_ID="]],
    ["no such variable", [`API_KEY=${SECRET}`]],
    ["nothing", []],
  ])("is null for %s", (_, variables) => {
    expect(readThreadId(environ(...variables), uid)).toBeNull();
  });

  test("is null when the text ends in the middle of it", () => {
    fs.writeFileSync(file, "BB_THREAD_ID=thr_abc");
    expect(readThreadId(file, uid)).toBeNull();
  });

  test("is never looked for in another user's process", () => {
    const path = environ("BB_THREAD_ID=thr_abc123");
    buffers.clear();
    expect(readThreadId(path, uid + 1)).toBeNull();
    expect(readThreadId(path, undefined)).toBeNull();
    expect(buffers.size).toBe(0);
  });

  test("is null for a process that is gone, and for a read that fails half way", () => {
    expect(readThreadId(join(folder, "gone"), uid)).toBeNull();
    const path = environ(`API_KEY=${SECRET}`, "BB_THREAD_ID=thr_abc123");
    hook.afterRead = () => {
      throw new Error(`EIO while reading ${SECRET}`);
    };
    expect(readThreadId(path, uid)).toBeNull();
  });
});
