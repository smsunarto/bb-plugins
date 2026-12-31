import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vite-plus/test";
import { testGit } from "../../test/git.ts";
import * as fs from "node:fs/promises";
import { readLocalBaseMove, readRemoteBaseMove, type BaseMove } from "./base-move.ts";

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

const readers = {
  local: readLocalBaseMove,
  remote: (dir: string, move: BaseMove, signal: AbortSignal) =>
    readRemoteBaseMove("file://" + dir, move, signal),
};
const deadline = () => AbortSignal.timeout(20_000);

test.each(["local", "remote"] as const)("a %s base move is read from git itself", async (where) => {
  const { dir, base, head, clean, conflicting, rewritten } = shared;
  const scratch = scratchDir();
  const read = (from: string, to: string, tip = head) =>
    readers[where](dir, { from, to, head: tip }, deadline());
  expect(await read(base, clean)).toBe("clean");
  expect(await read(base, conflicting)).toBe("conflict");
  expect(await read(clean, conflicting)).toBe("conflict");
  expect(await read(clean, base)).toBe("rewritten");
  expect(await read(base, rewritten)).toBe("rewritten");
  await expect(read(base, clean, "f".repeat(40))).rejects.toThrow();
  await expect(read("f".repeat(40), clean)).rejects.toThrow();
  await expect(
    readers[where](join(dir, "missing"), { from: base, to: clean, head }, deadline()),
  ).rejects.toThrow();
  expect(readdirSync(scratch)).toEqual([]);
});

test("no merge driver or GIT_ variable of the machine decides the answer", async () => {
  const { dir, git, base, head, conflicting } = history();
  git("config", "merge.quiet.driver", "true");
  writeFileSync(join(dir, ".gitattributes"), "* merge=quiet\n");
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  writeFileSync(join(dir, ".git", "info", "attributes"), "* merge=quiet\n");
  // Control: the checkout's own git hides the conflict.
  git("merge-tree", "--write-tree", conflicting, head);
  const move = { from: base, to: conflicting, head };
  expect(await readLocalBaseMove(dir, move, deadline())).toBe("conflict");

  const global = join(tempDir(), "gitconfig");
  writeFileSync(global, `[url "file:///nowhere/"]\n  insteadOf = file://\n`);
  vi.stubEnv("GIT_CONFIG_GLOBAL", global);
  vi.stubEnv("GIT_DIR", join(repo().dir, ".git"));
  onTestFinished(() => void vi.unstubAllEnvs());
  for (const read of Object.values(readers))
    expect(await read(dir, move, deadline())).toBe("conflict");
});

test("a very large conflict is still a conflict", async () => {
  const { dir, git } = repo();
  const names = Array.from({ length: 2500 }, (_, i) => `${"long-file-name-".repeat(12)}${i}`);
  const emit = (branch: string, mark: number, text: string, from?: number) => {
    const lines = [
      `commit refs/heads/${branch}`,
      `mark :${mark}`,
      `committer Test <test@example.com> 1700000000 +0000`,
      `data ${text.length}`,
      text,
      ...(from ? [`from :${from}`] : []),
    ];
    for (const name of names) {
      lines.push(`M 100644 inline ${name}`, `data ${text.length}`, text);
    }
    return lines.join("\n") + "\n";
  };
  const stream =
    emit("main", 1, "base") +
    emit("feature", 2, "feature", 1) +
    emit("main", 3, "main", 1) +
    "done\n";
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, input: stream });
  const base = git("rev-parse", "main~1");
  const head = git("rev-parse", "feature");
  const to = git("rev-parse", "main");
  // Control: with git's messages the output passes Node's default buffer of 1 MiB.
  let printed = "";
  try {
    git("merge-tree", "--write-tree", to, head);
  } catch (error) {
    printed = (error as { stdout: string }).stdout;
  }
  expect(printed.length).toBeGreaterThan(1024 * 1024);
  expect(await readLocalBaseMove(dir, { from: base, to, head }, deadline())).toBe("conflict");
}, 30_000);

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

test("the next read removes what a killed server left, and nothing newer", async () => {
  const { dir, base, head, clean } = shared;
  const scratch = scratchDir();
  for (const name of ["captain-base-old", "captain-base-new", "other-old"])
    mkdirSync(join(scratch, name));
  const old = new Date(Date.now() - 60 * 60_000);
  for (const name of ["captain-base-old", "other-old"]) utimesSync(join(scratch, name), old, old);
  expect(await readLocalBaseMove(dir, { from: base, to: clean, head }, deadline())).toBe("clean");
  expect(readdirSync(scratch).sort()).toEqual(["captain-base-new", "other-old"]);
});
