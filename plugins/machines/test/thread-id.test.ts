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
});
