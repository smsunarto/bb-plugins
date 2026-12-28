import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { readLocalBaseMove, readRemoteBaseMove, type BaseMove } from "./base-move.ts";

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "captain-move-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** main: base, clean, conflicting. feature: base, head. other: a root commit of its own. */
function history() {
  const dir = tempDir();
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
      { encoding: "utf8" },
    ).trim();
  const save = (file: string, text: string) => {
    writeFileSync(join(dir, file), text);
    git("add", file);
    git("commit", "--quiet", "-m", text);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "-b", "main");
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  const base = save("shared", "base");
  git("switch", "--quiet", "-c", "feature");
  const head = save("shared", "feature");
  git("switch", "--quiet", "main");
  const clean = save("other", "clean");
  const conflicting = save("shared", "conflicting");
  git("switch", "--quiet", "--orphan", "other");
  const rewritten = save("shared", "rewritten");
  return { dir, base, head, clean, conflicting, rewritten };
}

const readers = {
  local: readLocalBaseMove,
  remote: (dir: string, move: BaseMove, signal: AbortSignal) =>
    readRemoteBaseMove("file://" + dir, move, signal),
};

test.each(["local", "remote"] as const)("a %s base move is read from git itself", async (where) => {
  const { dir, base, head, clean, conflicting, rewritten } = history();
  const scratch = tempDir();
  vi.stubEnv("TMPDIR", scratch);
  onTestFinished(() => void vi.unstubAllEnvs());
  const read = (from: string, to: string, tip = head) =>
    readers[where](dir, { from, to, head: tip }, AbortSignal.timeout(20_000));
  expect(await read(base, clean)).toBe("clean");
  expect(await read(base, conflicting)).toBe("conflict");
  expect(await read(clean, conflicting)).toBe("conflict");
  expect(await read(clean, base)).toBe("rewritten");
  expect(await read(base, rewritten)).toBe("rewritten");
  await expect(read(base, clean, "f".repeat(40))).rejects.toThrow();
  await expect(read("f".repeat(40), clean)).rejects.toThrow();
  await expect(
    readers[where](
      join(dir, "missing"),
      { from: base, to: clean, head },
      AbortSignal.timeout(9000),
    ),
  ).rejects.toThrow();
  expect(readdirSync(scratch)).toEqual([]);
});

test("an aborted read says it timed out", async () => {
  const { dir, base, head, clean } = history();
  await expect(
    readLocalBaseMove(dir, { from: base, to: clean, head }, AbortSignal.abort()),
  ).rejects.toThrow("git timed out");
});
