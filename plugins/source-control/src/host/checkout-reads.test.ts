/**
 * The plain-git checkout reads other plugins use: a clone of a bare origin
 * on a feature branch with commits, uncommitted edits, and an untracked file.
 */
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { isolate } from "../../test/isolate.ts";
import { git } from "../../test/repos.ts";
import { readCheckoutFiles, readCheckoutPatches, readCheckoutStatus } from "./checkout-reads.ts";

const env = await isolate("source-control-checkout-reads");
const signal = new AbortController().signal;
let template = "";
let templateClone = "";
let second = "";

async function commit(dir: string, file: string, content: string, message: string) {
  await writeFile(join(dir, file), content);
  git(dir, "add", "--", file);
  git(dir, "commit", "--quiet", "-m", message);
  return git(dir, "rev-parse", "HEAD").trim();
}

beforeAll(async () => {
  template = join(env.root, "template");
  templateClone = join(template, "clone");
  const origin = join(template, "origin.git");
  await mkdir(templateClone, { recursive: true });
  git(template, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(templateClone, "init", "--quiet", "--initial-branch=main", ".");
  await commit(templateClone, "base.txt", "one\ntwo\n", "chore: base");
  git(templateClone, "remote", "add", "origin", origin);
  git(templateClone, "push", "--quiet", "-u", "origin", "main");
  git(templateClone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(templateClone, "switch", "--quiet", "-c", "feature");
  await commit(templateClone, "first.txt", "a\nb\nc\n", "feat: first");
  second = await commit(templateClone, "base.txt", "one\nTWO\n", "feat: second");
  // Uncommitted: an edit to a committed file, and an untracked one.
  await writeFile(join(templateClone, "first.txt"), "a\nb\nc\nd\n");
  await writeFile(join(templateClone, "notes.md"), "x\ny");
});

afterAll(async () => {
  await env.cleanup();
});

async function withMutableClone(run: (clone: string) => Promise<void>) {
  const scratch = join(env.root, `case-${Math.random().toString(36).slice(2)}`);
  const clone = join(scratch, "clone");
  await cp(templateClone, clone, { recursive: true });
  try {
    await run(clone);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

test("status reads a directory outside git as not-git, and a deleted one as missing", async () => {
  const plain = join(env.root, "plain");
  await mkdir(plain);
  expect(await readCheckoutStatus(plain, null, signal)).toEqual({ state: "not-git" });
  expect(await readCheckoutStatus(join(env.root, "gone"), null, signal)).toEqual({
    state: "missing",
  });
});

test("status and both patch reads include a staged version restored to HEAD on disk", () =>
  withMutableClone(async (clone) => {
    await writeFile(join(clone, "base.txt"), "staged only\n");
    git(clone, "add", "base.txt");
    await writeFile(join(clone, "base.txt"), "one\nTWO\n");
    expect(await readCheckoutStatus(clone, null, signal)).toMatchObject({
      uncommitted: { files: 3, additions: 4, deletions: 2 },
    });
    const target = { kind: "uncommitted" } as const;
    const read = await readCheckoutFiles(clone, target, signal);
    expect(read.files.map((file) => file.path)).toEqual(["base.txt", "first.txt", "notes.md"]);
    const patch = read.patches.find((file) => file.path === "base.txt");
    expect(patch?.patch).toContain("+staged only");
    expect(
      await readCheckoutPatches(clone, target, [{ path: "base.txt", previousPath: null }], signal),
    ).toEqual([patch]);
    const branch = await readCheckoutFiles(clone, { kind: "branch", base: "main" }, signal);
    expect(branch.patches.find((file) => file.path === "base.txt")?.patch).toContain("+TWO");
    expect(branch.patches.some((file) => file.patch.includes("+staged only"))).toBe(false);
  }));

test("a commit target lists that commit's own files, and its patches by path", async () => {
  const read = await readCheckoutFiles(
    templateClone,
    { kind: "commit", sha: second.slice(0, 7) },
    signal,
  );
  expect(read.files.map((file) => file.path)).toEqual(["base.txt"]);
  const patches = await readCheckoutPatches(
    templateClone,
    { kind: "commit", sha: second },
    [{ path: "base.txt", previousPath: null }],
    signal,
  );
  expect(patches).toHaveLength(1);
  expect(patches[0]?.patch).toContain("+TWO");
});

test("patches of an untracked and a renamed file", () =>
  withMutableClone(async (clone) => {
    git(clone, "mv", "base.txt", "moved.txt");
    const listed = await readCheckoutFiles(clone, { kind: "uncommitted" }, signal);
    const moved = listed.files.find((file) => file.path === "moved.txt");
    expect(moved).toMatchObject({ kind: "renamed", previousPath: "base.txt" });
    const patches = await readCheckoutPatches(
      clone,
      { kind: "uncommitted" },
      [
        { path: "moved.txt", previousPath: "base.txt" },
        { path: "notes.md", previousPath: null },
      ],
      signal,
    );
    expect(patches.map((patch) => [patch.path, patch.kind])).toEqual([
      ["moved.txt", "renamed"],
      ["notes.md", "added"],
    ]);
  }));
