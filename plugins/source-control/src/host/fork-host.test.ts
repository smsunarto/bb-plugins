/**
 * The host asking GitHub whether a checkout is a fork (BBP-215), through a
 * `gh` that answers from a script: asked only when the answer can change the
 * write, once and remembered, bounded, and before the write takes the
 * repository's write queue. Inside the queue nothing asks, so a slow GitHub
 * never holds up another write. Each test uses an origin no other test asked
 * about: the host remembers answers for the whole file.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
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
const commitOn = (checkout: string, file: string) => {
  git(checkout, "add", file);
  git(checkout, "commit", "--quiet", "-m", `feat: ${file}`);
  return git(checkout, "rev-parse", "HEAD").trim();
};

describe("GitHub is not asked when its answer cannot change the push", () => {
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
});

test("remote.pushDefault=. names no remote: a fork's main publishes to the fork, never reports itself up to date", async () => {
  const fork = await forkCheckout("dot");
  git(fork.checkout, "config", "remote.pushDefault", ".");
  expect(await push(fork.checkout, fork.head, fork.base)).toEqual({ status: "done" });
  expect(ref(fork.fork, "refs/heads/main")).toBe(fork.head);
  expect(ref(fork.up, "refs/heads/main")).toBe(fork.base);
});
