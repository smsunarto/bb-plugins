/**
 * The host's `track` step (BBP-198): it writes only config, so one with
 * nothing to point lets a read already running answer the reader who asks
 * after it, and tells no reader the checkout changed. One that writes does
 * neither: the next reader waits for a read of its own. That wait comes from
 * the change signal, which forgets the shared read; the host's own forget
 * after a write is a fallback for a signal that fails, and is not exercised here.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { isolate } from "../../test/isolate.ts";
import { BRANCH, buildRepos, git, type Repos } from "../../test/repos.ts";
import hostEntry from "./host.ts";

const env = await isolate("source-control-track");
let repos: Repos;
let shim = "";
let path = "";
let host = experimental_createHostEntryHarness(hostEntry);

/** How long the slowed `git status` takes, so a workspace read is still running when track answers. */
const SLOW_MS = 600;

beforeAll(async () => {
  repos = await buildRepos(env.root, false);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  shim = await mkdtemp(join(tmpdir(), "source-control-slow-git-"));
  await writeFile(
    join(shim, "git"),
    `#!/bin/sh\ncase "$1" in status) sleep ${SLOW_MS / 1000};; esac\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  path = process.env["PATH"] ?? "";
  process.env["PATH"] = `${shim}${delimiter}${path}`;
}, 60_000);

afterEach(async () => {
  await host.experimental_dispose();
  host = experimental_createHostEntryHarness(hostEntry);
});

afterAll(async () => {
  process.env["PATH"] = path;
  await host.experimental_dispose();
  await rm(shim, { recursive: true, force: true });
  await env.cleanup();
});

/** When a workspace read answers, in ms from `start`. */
const answered = (start: number) =>
  host
    .experimental_call("workspace", { path: repos.plain, readAs: "auto" })
    .then(() => performance.now() - start);
const track = () =>
  host.experimental_call("vcsAction", {
    path: repos.plain,
    readAs: "auto",
    action: { kind: "track", branch: BRANCH },
    expected: { head: null, target: null },
  });

/** A reader asking before the track and one asking after it: what track said, and how far apart their answers came. */
async function readersAround() {
  const start = performance.now();
  const first = answered(start);
  await new Promise((resolve) => setTimeout(resolve, SLOW_MS / 2));
  const result = await track();
  const [before, after] = await Promise.all([first, answered(start)]);
  return { result, apart: after - before };
}

test("a track with nothing to point leaves the running read to answer the next reader, and signals nothing", async () => {
  const { result, apart } = await readersAround();
  expect(result).toEqual({ status: "upToDate" });
  expect(apart).toBeLessThan(SLOW_MS / 4);
  expect(host.experimental_getSignals()).toEqual([]);
});

test("a track that writes makes the next reader wait for a read of its own, and says the checkout changed", async () => {
  git(repos.plain, "config", `branch.${BRANCH}.merge`, "refs/heads/main");
  const { result, apart } = await readersAround();
  expect(result).toEqual({ status: "done" });
  expect(apart).toBeGreaterThanOrEqual(SLOW_MS / 4);
  expect(host.experimental_getSignals()).toEqual([
    { signal: "checkoutChanged", payload: { paths: [repos.plain] } },
  ]);
});
