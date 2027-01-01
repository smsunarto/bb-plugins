/**
 * The host asking GitHub whether a checkout is a fork (BBP-215), through a
 * `gh` that answers from a script: asked only when the answer can change the
 * write, once and remembered, bounded, and before the write takes the
 * repository's write queue. Inside the queue nothing asks, so a slow GitHub
 * never holds up another write. Each test uses an origin no other test asked
 * about: the host remembers answers for the whole file.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { githubRemote } from "../../test/forge.ts";
import { isolate } from "../../test/isolate.ts";
import { plainFork } from "../../test/fork-layouts.ts";
import { git, ref } from "../../test/repos.ts";
import { execGh } from "../forge/exec-gh.ts";
import { cachedParentOf, ghParentOf } from "./fork.ts";
import { createHostEntry } from "./host.ts";

const TEST_LOOKUP_MS = 3_000;
const TEST_RETRY_MS = 800;
const env = await isolate("source-control-fork-host");
const host = experimental_createHostEntryHarness(
  createHostEntry(
    cachedParentOf(ghParentOf(execGh), { timeoutMs: TEST_LOOKUP_MS, retryMs: TEST_RETRY_MS }),
  ),
);
let shim = "";
let path = "";

beforeAll(async () => {
  shim = await mkdtemp(join(tmpdir(), "source-control-fake-gh-"));
  // me/slow* never answers; any other repository is a fork of project/app.
  await writeFile(
    join(shim, "gh"),
    [
      "#!/bin/sh",
      `echo "$*" >> '${shim}/log'`,
      'case "$*" in *repos/me/slow*) exec sleep 30;; esac',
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

const forkCheckout = (name: string, slug?: string) => plainFork(env.root, name, slug);

const push = (checkout: string, head: string, base: string) =>
  host.experimental_call("vcsAction", {
    path: checkout,
    action: { kind: "push", branch: "main", force: false, acceptedLoss: [] },
    expected: { head, target: base },
  });
const ghLog = () => readFile(join(shim, "log"), "utf8").catch(() => "");
const asked = async (repo: string) =>
  (await ghLog()).split("\n").filter((line) => line.includes(`repos/${repo} `)).length;
const commitOn = (checkout: string, file: string) => {
  git(checkout, "add", file);
  git(checkout, "commit", "--quiet", "-m", `feat: ${file}`);
  return git(checkout, "rev-parse", "HEAD").trim();
};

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

async function waitForFile(file: string, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      await readFile(file);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

async function waitForAsked(repo: string, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if ((await asked(repo)) >= 1) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for GitHub lookup of ${repo}`);
}

test("a GitHub that never answers holds no other write on the repository, and the push goes on once its bound passes", async () => {
  const slow = await forkCheckout("slow");
  let pushSettled = false;
  const pushing = push(slow.checkout, slow.head, slow.base).finally(() => {
    pushSettled = true;
  });
  await waitForAsked("me/slow");
  const askedAt = performance.now();
  // Another write on the same repository, asked while GitHub is silent.
  await writeFile(join(slow.checkout, "two.txt"), "two\n");
  const committed = await host.experimental_call("vcsAction", {
    path: slow.checkout,
    action: { kind: "commit", branch: "main", message: "feat: two", paths: ["two.txt"] },
    expected: { head: slow.head, target: slow.base },
  });
  expect(committed).toEqual({ status: "done" });
  expect(pushSettled).toBe(false);
  expect(performance.now() - askedAt).toBeLessThan(TEST_LOOKUP_MS);
  // Once the bound passes the push goes on, and finds the head the commit moved.
  expect(await pushing).toMatchObject({ status: "conflict" });
  expect(performance.now() - askedAt).toBeLessThan(TEST_LOOKUP_MS + 6_000);
  expect(ref(slow.fork, "refs/heads/main")).toBe(slow.base);
}, 20_000);

test("a write waiting in the queue asks GitHub nothing there: its question timed out and expired while a push held the queue", async () => {
  const slow = await forkCheckout("queued", "me/slow-queued");
  const startedFile = join(slow.up, "hook-started");
  // GitHub cannot say and nothing is remembered, so main pushes to the upstream it tracks,
  // which takes 1.3 s. The push starts once its question times out at TEST_LOOKUP_MS, and that
  // answer is asked again TEST_RETRY_MS later: 1.3 s is longer than TEST_RETRY_MS, so the answer
  // is due again while the push runs.
  await writeFile(
    join(slow.up, "hooks", "pre-receive"),
    `#!/bin/sh\ncat >/dev/null\ntouch '${startedFile}'\nsleep 1.3\n`,
  );
  await chmod(join(slow.up, "hooks", "pre-receive"), 0o755);
  let pushed = 0;
  let tracked = 0;
  const pushing = push(slow.checkout, slow.head, slow.base).then((result) => {
    pushed = performance.now();
    return result;
  });
  await waitForAsked("me/slow-queued");
  const tracking = host
    .experimental_call("vcsAction", {
      path: slow.checkout,
      action: { kind: "track", branch: "main" },
      expected: { head: slow.head, target: slow.base },
    })
    .then((result) => {
      tracked = performance.now();
      return result;
    });
  // Wait until the push has timed out GitHub and holds the write queue before queuing commit.
  await waitForFile(startedFile);
  await writeFile(join(slow.checkout, "two.txt"), "two\n");
  const committing = host.experimental_call("vcsAction", {
    path: slow.checkout,
    action: { kind: "commit", branch: "main", message: "feat: two", paths: ["two.txt"] },
    expected: { head: slow.head, target: slow.base },
  });
  expect(await pushing).toEqual({ status: "done" });
  expect(await tracking).toEqual({ status: "upToDate" });
  expect(await committing).toEqual({ status: "done" });
  // The track ahead of the commit read what the push's question left, and asked nothing.
  expect(tracked - pushed).toBeLessThan(TEST_LOOKUP_MS);
  expect(await asked("me/slow-queued")).toBe(1);
  expect(ref(slow.up, "refs/heads/main")).toBe(slow.head);
}, 40_000);

describe("GitHub is not asked when its answer cannot change the push", () => {
  test("the project cloned as origin, a contributor's fork added: main tracks origin", async () => {
    const dir = join(env.root, "maintainer");
    const [project, alice, seed, checkout] = ["project.git", "alice.git", "seed", "checkout"].map(
      (each) => join(dir, each),
    ) as [string, string, string, string];
    await mkdir(seed, { recursive: true });
    git(dir, "init", "--bare", "--quiet", "--initial-branch=main", project);
    git(dir, "init", "--bare", "--quiet", "--initial-branch=main", alice);
    git(seed, "init", "--quiet", "--initial-branch=main", ".");
    await writeFile(join(seed, "base.txt"), "base\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "chore: base");
    git(seed, "push", "--quiet", project, "main");
    git(dir, "clone", "--quiet", project, checkout);
    const base = git(checkout, "rev-parse", "HEAD").trim();
    git(checkout, "remote", "remove", "origin");
    githubRemote(checkout, "origin", "maintainer/app", project);
    githubRemote(checkout, "alice", "alice/app", alice);
    git(checkout, "fetch", "--quiet", "origin");
    git(checkout, "branch", "--quiet", "--set-upstream-to=origin/main", "main");
    await writeFile(join(checkout, "one.txt"), "one\n");
    const head = commitOn(checkout, "one.txt");
    const before = await ghLog();
    expect(await push(checkout, head, base)).toEqual({ status: "done" });
    expect(ref(project, "refs/heads/main")).toBe(head);
    expect(await ghLog()).toBe(before);
  });

  test("a fork's feature branch that tracks its own name on origin", async () => {
    const fork = await forkCheckout("feature");
    git(fork.checkout, "switch", "--quiet", "-c", "feat");
    git(fork.checkout, "push", "--quiet", "-u", "origin", "feat");
    await writeFile(join(fork.checkout, "two.txt"), "two\n");
    const head = commitOn(fork.checkout, "two.txt");
    const before = await ghLog();
    const pushed = await host.experimental_call("vcsAction", {
      path: fork.checkout,
      action: { kind: "push", branch: "feat", force: false, acceptedLoss: [] },
      expected: { head, target: fork.base },
    });
    expect(pushed).toEqual({ status: "done" });
    expect(ref(fork.fork, "refs/heads/feat")).toBe(head);
    expect(await ghLog()).toBe(before);
  });

  test("a fork's main whose push remote is already origin, as its first push leaves it", async () => {
    const fork = await forkCheckout("pushed");
    git(fork.checkout, "config", "branch.main.pushRemote", "origin");
    const before = await ghLog();
    expect(await push(fork.checkout, fork.head, fork.base)).toEqual({ status: "done" });
    expect(ref(fork.fork, "refs/heads/main")).toBe(fork.head);
    expect(ref(fork.up, "refs/heads/main")).toBe(fork.base);
    expect(await ghLog()).toBe(before);
  });
});

test("remote.pushDefault=. names no remote: a fork's main publishes to the fork, never reports itself up to date", async () => {
  const fork = await forkCheckout("dot");
  git(fork.checkout, "config", "remote.pushDefault", ".");
  expect(await push(fork.checkout, fork.head, fork.base)).toEqual({ status: "done" });
  expect(ref(fork.fork, "refs/heads/main")).toBe(fork.head);
  expect(ref(fork.up, "refs/heads/main")).toBe(fork.base);
});
