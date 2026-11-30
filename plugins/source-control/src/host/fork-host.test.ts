/**
 * The host asking GitHub whether a checkout is a fork (BBP-215), through a
 * `gh` that answers from a script: asked once and remembered, bounded, and
 * asked before the write takes the repository's write queue, so a slow
 * GitHub never holds up another write.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { githubRemote } from "../../test/forge.ts";
import { isolate } from "../../test/isolate.ts";
import { git, ref } from "../../test/repos.ts";
import { LOOKUP_MS } from "./fork.ts";
import hostEntry from "./host.ts";

const env = await isolate("source-control-fork-host");
const host = experimental_createHostEntryHarness(hostEntry);
let shim = "";
let path = "";

beforeAll(async () => {
  shim = await mkdtemp(join(tmpdir(), "source-control-fake-gh-"));
  // me/slow never answers; any other repository is a fork of project/app.
  await writeFile(
    join(shim, "gh"),
    [
      "#!/bin/sh",
      `echo "$*" >> '${shim}/log'`,
      'case "$*" in *repos/me/slow*) sleep 30;; esac',
      `echo '[true,"project/app","main"]'`,
    ].join("\n"),
    { mode: 0o755 },
  );
  path = process.env["PATH"] ?? "";
  process.env["PATH"] = `${shim}${delimiter}${path}`;
});

afterAll(async () => {
  process.env["PATH"] = path;
  await host.experimental_dispose();
  await rm(shim, { recursive: true, force: true });
  await env.cleanup();
});

/** A fork checkout: origin is github.com/me/<name>, upstream project/app, and main tracks upstream/main, one commit ahead. */
async function forkCheckout(name: string) {
  const dir = join(env.root, name);
  const [up, fork, seed, checkout] = ["up.git", "fork.git", "seed", "checkout"].map((each) =>
    join(dir, each),
  ) as [string, string, string, string];
  await mkdir(seed, { recursive: true });
  git(dir, "init", "--bare", "--quiet", "--initial-branch=main", up);
  git(dir, "init", "--bare", "--quiet", "--initial-branch=main", fork);
  git(seed, "init", "--quiet", "--initial-branch=main", ".");
  await writeFile(join(seed, "base.txt"), "base\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "chore: base");
  git(seed, "push", "--quiet", up, "main");
  git(seed, "push", "--quiet", fork, "main");
  git(dir, "clone", "--quiet", fork, checkout);
  const base = git(checkout, "rev-parse", "HEAD").trim();
  git(checkout, "remote", "remove", "origin");
  githubRemote(checkout, "origin", `me/${name}`, fork);
  githubRemote(checkout, "upstream", "project/app", up);
  git(checkout, "fetch", "--quiet", "origin");
  git(checkout, "fetch", "--quiet", "upstream");
  git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(checkout, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
  await writeFile(join(checkout, "one.txt"), "one\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "feat: one");
  return { up, fork, checkout, base, head: git(checkout, "rev-parse", "HEAD").trim() };
}

const push = (checkout: string, head: string, base: string) =>
  host.experimental_call("vcsAction", {
    path: checkout,
    readAs: "auto",
    action: { kind: "push", branch: "main", force: false, acceptedLoss: [] },
    expected: { head, target: base },
  });
const asked = async (repo: string) =>
  (await readFile(join(shim, "log"), "utf8").catch(() => ""))
    .split("\n")
    .filter((line) => line.includes(`repos/${repo} `)).length;

test("a fork's main pushes to the fork, GitHub asked once for its origin and remembered", async () => {
  const fork = await forkCheckout("app");
  expect(await push(fork.checkout, fork.head, fork.base)).toEqual({ status: "done" });
  expect(ref(fork.fork, "refs/heads/main")).toBe(fork.head);
  expect(ref(fork.up, "refs/heads/main")).toBe(fork.base);
  await writeFile(join(fork.checkout, "two.txt"), "two\n");
  git(fork.checkout, "add", ".");
  git(fork.checkout, "commit", "--quiet", "-m", "feat: two");
  const two = git(fork.checkout, "rev-parse", "HEAD").trim();
  expect(await push(fork.checkout, two, fork.base)).toEqual({ status: "done" });
  expect(await asked("me/app")).toBe(1);
  const log = await readFile(join(shim, "log"), "utf8");
  expect(log).toContain("api --hostname github.com repos/me/app");
});

test("a GitHub that never answers holds no other write on the repository, and the push goes on once its bound passes", async () => {
  const slow = await forkCheckout("slow");
  const start = performance.now();
  const pushing = push(slow.checkout, slow.head, slow.base);
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Another write on the same repository, asked while GitHub is silent.
  await writeFile(join(slow.checkout, "two.txt"), "two\n");
  const committed = await host.experimental_call("vcsAction", {
    path: slow.checkout,
    readAs: "auto",
    action: { kind: "commit", branch: "main", message: "feat: two", paths: ["two.txt"] },
    expected: { head: slow.head, target: slow.base },
  });
  expect(committed).toEqual({ status: "done" });
  expect(performance.now() - start).toBeLessThan(LOOKUP_MS);
  // Once the bound passes the push goes on, and finds the head the commit moved.
  expect(await pushing).toMatchObject({ status: "conflict" });
  expect(performance.now() - start).toBeLessThan(LOOKUP_MS + 3_000);
  expect(ref(slow.fork, "refs/heads/main")).toBe(slow.base);
});
