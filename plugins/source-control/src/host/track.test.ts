/**
 * The host's `track` step (BBP-198): it writes only config, so one with
 * nothing to point lets a read already running stay shared and tells no
 * reader the checkout changed. One that writes does neither.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { isolate } from "../../test/isolate.ts";
import { BRANCH, buildRepos, git, type Repos } from "../../test/repos.ts";
import hostEntry from "./host.ts";

const env = await isolate("source-control-track");
const host = experimental_createHostEntryHarness(hostEntry);
let repos: Repos;
let shim = "";
let path = "";

beforeAll(async () => {
  repos = await buildRepos(env.root, false);
  // A git whose `status` is slow and logged, so a workspace read is still running when track answers.
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  shim = await mkdtemp(join(tmpdir(), "source-control-slow-git-"));
  await writeFile(
    join(shim, "git"),
    `#!/bin/sh\ncase "$1" in status) echo status >> '${shim}/log'; sleep 0.5;; esac\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  path = process.env["PATH"] ?? "";
  process.env["PATH"] = `${shim}${delimiter}${path}`;
}, 60_000);

afterAll(async () => {
  process.env["PATH"] = path;
  await host.experimental_dispose();
  await rm(shim, { recursive: true, force: true });
  await env.cleanup();
});

const statusReads = async () =>
  (await readFile(join(shim, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
const read = () => host.experimental_call("workspace", { path: repos.plain, readAs: "auto" });
const track = () =>
  host.experimental_call("vcsAction", {
    path: repos.plain,
    readAs: "auto",
    action: { kind: "track", branch: BRANCH },
    expected: { head: null, target: null },
  });

/** A read started before `step` and one started after it, and how many status reads they took. */
async function around(step: () => Promise<unknown>) {
  const before = await statusReads();
  const first = read();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const result = await step();
  const second = read();
  await Promise.all([first, second]);
  return { result, reads: (await statusReads()) - before };
}

test("a track with nothing to point leaves a running read shared and signals nothing", async () => {
  expect(await around(track)).toEqual({ result: { status: "upToDate" }, reads: 1 });
  expect(host.experimental_getSignals()).toEqual([]);
});

test("a track that writes starts the next read afresh and says the checkout changed", async () => {
  git(repos.plain, "config", `branch.${BRANCH}.merge`, "refs/heads/main");
  expect(await around(track)).toEqual({ result: { status: "done" }, reads: 2 });
  expect(host.experimental_getSignals()).toEqual([
    { signal: "checkoutChanged", payload: { paths: [repos.plain] } },
  ]);
});
