/** A Change's range on a real repository: files with sizes, a rename and a binary, patches and commits. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, test } from "vite-plus/test";
import { isolate } from "../../test/isolate.ts";
import { git } from "../../test/repos.ts";
import {
  parseCheckAttr,
  parseNumstat,
  parseRawAndNumstat,
  parseRawBlobs,
  rangeCommits,
  rangeFiles,
  rangePatches,
  resolveBase,
} from "./range.ts";

const env = await isolate("source-control-range");
const signal = new AbortController().signal;
let repo = "",
  base = "",
  head = "";

beforeAll(async () => {
  repo = join(env.root, "repo");
  await mkdir(repo);
  git(repo, "init", "--quiet", "-b", "main");
  await writeFile(
    join(repo, "old.ts"),
    "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
  );
  await writeFile(join(repo, "keep.ts"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "base");
  base = git(repo, "rev-parse", "HEAD").trim();
  git(repo, "mv", "old.ts", "new.ts");
  await writeFile(join(repo, "keep.ts"), "one\ntwo\nthree\n");
  await writeFile(join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "Rename and grow");
  head = git(repo, "rev-parse", "HEAD").trim();
});

test("files say their kind, old path, size and head blob; a binary counts nothing", async () => {
  const files = await rangeFiles(repo, base, head, signal);
  const blob = (path: string) => git(repo, "rev-parse", `${head}:${path}`).trim();
  expect(files.map((file) => [file.path, file.blob]).toSorted()).toEqual(
    ["keep.ts", "logo.bin", "new.ts"].map((path) => [path, blob(path)]),
  );
  expect(
    files.map(({ blob: _blob, ...file }) => file).toSorted((a, b) => a.path.localeCompare(b.path)),
  ).toEqual([
    {
      path: "keep.ts",
      kind: "modified",
      previousPath: null,
      additions: 2,
      deletions: 0,
      binary: false,
    },
    {
      path: "logo.bin",
      kind: "added",
      previousPath: null,
      additions: 0,
      deletions: 0,
      binary: true,
    },
    {
      path: "new.ts",
      kind: "renamed",
      previousPath: "old.ts",
      additions: 0,
      deletions: 0,
      binary: false,
    },
  ]);
});

test("patches for the asked paths only, with a rename paired by its old path", async () => {
  const { files } = await rangePatches(repo, base, head, ["new.ts", "old.ts", "keep.ts"], signal);
  expect(files.map((file) => [file.path, file.kind, file.previousPath])).toEqual([
    ["keep.ts", "modified", null],
    ["new.ts", "renamed", "old.ts"],
  ]);
  expect(files[0]!.patch).toContain("+two");
});

test("commits newest first", async () => {
  expect((await rangeCommits(repo, base, head, signal)).map((commit) => commit.subject)).toEqual([
    "Rename and grow",
  ]);
});

test("one commit's own files, read against its first parent", async () => {
  const files = await rangeFiles(repo, `${head}^`, head, signal);
  expect(files.map((file) => file.path).toSorted()).toEqual(["keep.ts", "logo.bin", "new.ts"]);
});

test("a base named by branch is that branch on the remote, else the remote's default", async () => {
  // Under the suite root, so the root's removal takes it even if teardown below fails.
  const remote = await mkdtemp(join(env.root, "remote-"));
  try {
    git(remote, "init", "--quiet", "--bare", "-b", "main");
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "--quiet", "origin", `${base}:refs/heads/main`, `${head}:refs/heads/next`);
    git(repo, "fetch", "--quiet", "origin");
    // A remote added by hand has no HEAD: `main` stands in for the default.
    expect(await resolveBase(repo, "branch:", signal)).toBe(base);
    expect(await resolveBase(repo, "branch:next", signal)).toBe(head);
    expect(await resolveBase(repo, "branch:gone", signal)).toBe(base);
    expect(await resolveBase(repo, base, signal)).toBe(base);
  } finally {
    await rm(remote, { recursive: true, force: true });
    // Absent when the setup above failed; that failure is the one to report.
    if (git(repo, "remote").split("\n").includes("origin")) git(repo, "remote", "remove", "origin");
  }
});

test("raw records give each head path its blob: none for a deletion, the new path's for a rename", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const zero = "0".repeat(40);
  const raw = [
    `:100644 000000 ${a} ${zero} D`,
    "gone.ts",
    `:100644 100644 ${a} ${b} R087`,
    "old.ts",
    "new.ts",
    `:000000 100644 ${zero} ${b} A`,
    "added.ts",
    "",
  ].join("\0");
  expect([...parseRawBlobs(raw)]).toEqual([
    ["gone.ts", null],
    ["new.ts", b],
    ["added.ts", b],
  ]);
});

test("parseNumstat and parseRawAndNumstat preserve filenames containing literal tabs", () => {
  const blob = "c".repeat(40);
  const numstat = "3\t1\tdir/with\ttab.ts\0-\t-\tbin\tfile.dat\0";
  expect([...parseNumstat(numstat)]).toEqual([
    ["dir/with\ttab.ts", { additions: 3, deletions: 1, binary: false }],
    ["bin\tfile.dat", { additions: 0, deletions: 0, binary: true }],
  ]);
  const combined = [
    `:100644 100644 ${"a".repeat(40)} ${blob} M`,
    "dir/with\ttab.ts",
    `3\t1\tdir/with\ttab.ts`,
    "",
  ].join("\0");
  expect(parseRawAndNumstat(combined)).toEqual([
    {
      kind: "modified",
      path: "dir/with\ttab.ts",
      previousPath: null,
      additions: 3,
      deletions: 1,
      binary: false,
      blob,
    },
  ]);
});

test("rangePatches handles literal pathspecs with brackets and globs", async () => {
  const globRepo = await mkdtemp(join(env.root, "glob-"));
  try {
    git(globRepo, "init", "--quiet", "-b", "main");
    await writeFile(join(globRepo, "[id].tsx"), "one\n");
    git(globRepo, "add", ".");
    git(globRepo, "commit", "--quiet", "-m", "base");
    const first = git(globRepo, "rev-parse", "HEAD").trim();
    await writeFile(join(globRepo, "[id].tsx"), "two\n");
    git(globRepo, "add", ".");
    git(globRepo, "commit", "--quiet", "-m", "edit");
    const second = git(globRepo, "rev-parse", "HEAD").trim();
    const { files } = await rangePatches(globRepo, first, second, ["[id].tsx"], signal);
    expect(files).toHaveLength(1);
    expect(files[0]!.path).toBe("[id].tsx");
    expect(files[0]!.patch).toContain("+two");
  } finally {
    await rm(globRepo, { recursive: true, force: true });
  }
});

test("parseCheckAttr reads set, true, unset, false, and ignores unspecified", () => {
  const out = [
    "a.go",
    "linguist-generated",
    "set",
    "b.go",
    "linguist-generated",
    "true",
    "c.gen.go",
    "linguist-generated",
    "false",
    "d.gen.go",
    "linguist-generated",
    "unset",
    "e.go",
    "linguist-generated",
    "unspecified",
    "",
  ].join("\0");
  expect([...parseCheckAttr(out)]).toEqual([
    ["a.go", true],
    ["b.go", true],
    ["c.gen.go", false],
    ["d.gen.go", false],
  ]);
});

test("rangeFiles reads linguist-generated from .gitattributes at head even when working tree differs", async () => {
  const attrRepo = await mkdtemp(join(env.root, "attr-"));
  try {
    git(attrRepo, "init", "--quiet", "-b", "main");
    await writeFile(join(attrRepo, "base.txt"), "base\n");
    git(attrRepo, "add", ".");
    git(attrRepo, "commit", "--quiet", "-m", "base");
    const first = git(attrRepo, "rev-parse", "HEAD").trim();

    await writeFile(
      join(attrRepo, ".gitattributes"),
      "custom.out linguist-generated=true\nkept.gen.go linguist-generated=false\n",
    );
    await writeFile(join(attrRepo, "custom.out"), "generated content\n");
    await writeFile(join(attrRepo, "kept.gen.go"), "package kept\n");
    await writeFile(join(attrRepo, "plain.go"), "package plain\n");
    git(attrRepo, "add", ".");
    git(attrRepo, "commit", "--quiet", "-m", "add attributes");
    const attrCommit = git(attrRepo, "rev-parse", "HEAD").trim();

    // Remove .gitattributes in working tree so only --source=<head> sees it.
    await rm(join(attrRepo, ".gitattributes"));

    const files = await rangeFiles(attrRepo, first, attrCommit, signal);
    const byPath = new Map(files.map((file) => [file.path, file.generated]));
    expect(byPath.get("custom.out")).toBe(true);
    expect(byPath.get("kept.gen.go")).toBe(false);
    expect(byPath.get("plain.go")).toBeUndefined();
  } finally {
    await rm(attrRepo, { recursive: true, force: true });
  }
});
