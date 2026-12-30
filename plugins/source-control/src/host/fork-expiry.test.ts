/**
 * A fork's answer that comes due for asking again while a write waits in the
 * repository's write queue (BBP-215, round 4). The write acts on what its own
 * question found before the queue, and the forge keeps its last definite
 * answer past its time, so the write still publishes to the fork. The host's
 * forge is the real cache over a table, on a clock the test moves; `blind`
 * makes its cache-only reads say nothing, and `asks` holds each question put
 * to it, so a test can wait for one instead of sleeping.
 */
import { afterAll, describe, expect, test, vi } from "vite-plus/test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { stubForge, type Parents } from "../../test/forge.ts";
import { plainFork } from "../../test/fork-layouts.ts";
import { isolate } from "../../test/isolate.ts";
import { git, ref } from "../../test/repos.ts";
import { cachedParentOf, KNOWN_MS, primed } from "./fork.ts";
import { runGitWrite } from "./git-actions.ts";
import { branchFork } from "./git-workspace.ts";
import hostEntry from "./host.ts";

const clock = vi.hoisted(() => ({
  now: 0,
  blind: false,
  asked: [] as string[],
  asks: [] as Promise<unknown>[],
}));
vi.mock("./fork.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./fork.ts")>();
  const forge = real.cachedParentOf(
    async (repo) => {
      clock.asked.push(`${repo.owner}/${repo.name}`);
      return { repo: { owner: "project", name: "app" }, defaultBranch: "main" };
    },
    { now: () => clock.now },
  );
  return {
    ...real,
    hostForge: {
      ask: (repo, signal) => {
        const answer = forge.ask(repo, signal);
        clock.asks.push(answer);
        return answer;
      },
      known: (repo, signal) =>
        clock.blind ? Promise.resolve(undefined) : forge.known(repo, signal),
    } satisfies import("./fork.ts").Forge,
  };
});

const env = await isolate("source-control-fork-expiry");
const host = experimental_createHostEntryHarness(hostEntry);
const signal = new AbortController().signal;
const FORK = { "me/app": { parent: "project/app", defaultBranch: "main" }, "project/app": null };
/** The checkout's local config, from a read that must succeed. */
const localConfig = (cwd: string) =>
  git(cwd, "config", "--local", "--list", "--name-only").split("\n");

afterAll(async () => {
  await host.experimental_dispose();
  await env.cleanup();
});

test("plain git, through the host: the push acts on its own question's answer, never on a read inside the queue", async () => {
  const fork = await plainFork(env.root, "blind", "me/blind");
  clock.blind = true;
  try {
    const pushed = await host.experimental_call("vcsAction", {
      path: fork.checkout,
      action: { kind: "push", branch: "main", force: false, acceptedLoss: [] },
      expected: { head: fork.head, target: fork.base },
    });
    expect(pushed).toEqual({ status: "done" });
  } finally {
    clock.blind = false;
  }
  expect(ref(fork.fork, "refs/heads/main")).toBe(fork.head);
  expect(ref(fork.up, "refs/heads/main")).toBe(fork.base);
});

test("a write never acts on an answer its own question did not get: origin re-pointed while it waits", async () => {
  const fork = await plainFork(env.root, "repointed", "me/app");
  let now = 0;
  const parents: Parents = {
    "me/app": { parent: "project/app", defaultBranch: "main" },
    "me/old": { parent: "project/app", defaultBranch: "main" },
  };
  const github = stubForge(parents);
  const forge = cachedParentOf(github, { now: () => now });
  // Another checkout's push, a day ago: me/old was then a fork of project/app. It is no longer.
  await forge.ask({ owner: "me", name: "old" }, signal);
  parents["me/old"] = null;
  now = 24 * 60 * 60_000;
  const write = primed(forge);
  expect(await branchFork(fork.checkout, "main", write.ask, signal)).not.toBeNull();
  // While the push waits in the queue, origin is re-pointed to me/old (the same bare repository).
  git(fork.checkout, "remote", "set-url", "origin", "https://github.com/me/old.git");
  git(
    fork.checkout,
    "config",
    "--add",
    `url.${fork.fork}.insteadOf`,
    "https://github.com/me/old.git",
  );
  const pushed = await runGitWrite(
    fork.checkout,
    { kind: "push", branch: "main", force: false, acceptedLoss: [] },
    signal,
    write.answered,
  );
  // GitHub cannot say about me/old for this write, so main publishes as it would on base.
  expect(pushed).toEqual({ status: "done" });
  expect(ref(fork.up, "refs/heads/main")).toBe(fork.head);
  expect(ref(fork.fork, "refs/heads/main")).toBe(fork.base);
  expect(localConfig(fork.checkout)).toContain("branch.main.merge");
  expect(localConfig(fork.checkout)).not.toContain("branch.main.pushremote");
  expect(github.asked).toEqual(["me/old", "me/app"]);
});

describe("an answer remembered at the prime and due again by the read inside the queue", () => {
  test("plain git: a fork's main still publishes to the fork", async () => {
    const fork = await plainFork(env.root, "due", "me/app");
    let now = 0;
    const github = stubForge(FORK);
    const forge = cachedParentOf(github, { now: () => now });
    await forge.ask({ owner: "me", name: "app" }, signal);
    // The push's question, just before the hour is up: answered from memory.
    now = KNOWN_MS - 500;
    expect(await branchFork(fork.checkout, "main", forge.ask, signal)).not.toBeNull();
    // Read inside the queue a second later.
    now = KNOWN_MS + 500;
    const pushed = await runGitWrite(
      fork.checkout,
      { kind: "push", branch: "main", force: false, acceptedLoss: [] },
      signal,
      forge.known,
    );
    expect(pushed).toEqual({ status: "done" });
    expect(ref(fork.fork, "refs/heads/main")).toBe(fork.head);
    expect(ref(fork.up, "refs/heads/main")).toBe(fork.base);
    expect(git(fork.checkout, "config", "--get", "branch.main.pushRemote").trim()).toBe("origin");
    expect(github.asked).toEqual(["me/app"]);
  });
});
