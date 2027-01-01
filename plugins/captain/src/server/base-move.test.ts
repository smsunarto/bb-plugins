import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vite-plus/test";
import { testGit } from "../../test/git.ts";
import * as fs from "node:fs/promises";
import { readLocalBaseMove, readRemoteBaseMove } from "./base-move.ts";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

function tempDir(cleanup = true) {
  const dir = mkdtempSync(join(tmpdir(), "captain-move-test-"));
  if (cleanup) onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Send the reader's scratch repositories to a directory of their own. */
function scratchDir() {
  const dir = tempDir();
  vi.stubEnv("TMPDIR", dir);
  onTestFinished(() => void vi.unstubAllEnvs());
  return dir;
}

function repo(cleanup = true) {
  const dir = tempDir(cleanup);
  const git = testGit(dir);
  const save = (files: Record<string, string>, message: string) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    git("add", ".");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "-b", "main");
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  return { dir, git, save };
}

/** main: base, clean, conflicting. feature: base, head. other: a root commit of its own. */
function history(cleanup = true) {
  const { dir, git, save } = repo(cleanup);
  const base = save({ shared: "base" }, "base");
  git("switch", "--quiet", "-c", "feature");
  const head = save({ shared: "feature" }, "feature");
  git("switch", "--quiet", "main");
  const clean = save({ other: "clean" }, "clean");
  const conflicting = save({ shared: "conflicting" }, "conflicting");
  git("switch", "--quiet", "--orphan", "other");
  const rewritten = save({ shared: "base" }, "rewritten");
  git("switch", "--quiet", "main");
  return { dir, git, base, head, clean, conflicting, rewritten };
}

let shared: ReturnType<typeof history>;
beforeAll(() => {
  shared = history(false);
});
afterAll(() => {
  if (shared) rmSync(shared.dir, { recursive: true, force: true });
});

const deadline = () => AbortSignal.timeout(20_000);

test("an aborted read ends its git processes and leaves nothing behind", async () => {
  const { dir, base, head, clean } = shared;
  const scratch = scratchDir();
  const move = { from: base, to: clean, head };
  await expect(readLocalBaseMove(dir, move, AbortSignal.abort())).rejects.toThrow("git timed out");

  const open = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    open.add(
      socket
        .resume()
        .on("error", () => undefined)
        .on("close", () => open.delete(socket)),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  const { port } = server.address() as import("node:net").AddressInfo;
  const stop = new AbortController();
  const read = readRemoteBaseMove(`http://127.0.0.1:${port}/a.git`, move, stop.signal);
  read.catch(() => undefined);
  // The helper process of `git fetch` is the one that connects.
  await vi.waitFor(() => expect(open.size).toBe(1), { timeout: 10_000 });
  expect(readdirSync(scratch)).toHaveLength(1);
  stop.abort();
  await expect(read).rejects.toThrow("git timed out");
  expect(readdirSync(scratch)).toEqual([]);
  await vi.waitFor(() => expect(open.size).toBe(0), { timeout: 5000 });
  expect(readdirSync(scratch)).toEqual([]);
});

test("a failed cleanup hides neither the answer nor the real error", async () => {
  const { dir, base, head, clean } = shared;
  scratchDir();
  const read = (tip: string) =>
    readLocalBaseMove(dir, { from: base, to: clean, head: tip }, deadline());
  const busy = new Error("EBUSY: resource busy");
  vi.mocked(fs.rm).mockRejectedValueOnce(busy);
  expect(await read(head)).toBe("clean");
  vi.mocked(fs.rm).mockRejectedValueOnce(busy);
  await expect(read("f".repeat(40))).rejects.toThrow(/merge/u);
});
