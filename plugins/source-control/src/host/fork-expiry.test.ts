/**
 * A fork's answer that comes due for asking again while a write waits in the
 * repository's write queue (BBP-215, round 4). The write acts on what its own
 * question found before the queue, and the forge keeps its last definite
 * answer past its time, so the write still publishes to the fork. The host's
 * forge is the real cache over a table, on a clock the test moves; `blind`
 * makes its cache-only reads say nothing.
 */
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { stubForge } from "../../test/forge.ts";
import { butlerBranch, butlerFork, plainFork } from "../../test/fork-layouts.ts";
import { isolate } from "../../test/isolate.ts";
import { git, ref } from "../../test/repos.ts";
import { projectFork, runButWrite } from "./actions.ts";
import { cachedParentOf, KNOWN_MS } from "./fork.ts";
import { runGitWrite } from "./git-actions.ts";
import { branchFork } from "./git-workspace.ts";
import hostEntry from "./host.ts";

const clock = vi.hoisted(() => ({ now: 0, blind: false, asked: [] as string[] }));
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
      ask: forge.ask,
      known: (repo, signal) =>
        clock.blind ? Promise.resolve(undefined) : forge.known(repo, signal),
    } satisfies import("./fork.ts").Forge,
  };
});

const env = await isolate("source-control-fork-expiry");
const host = experimental_createHostEntryHarness(hostEntry);
const signal = new AbortController().signal;
const FORK = { "me/app": { parent: "project/app", defaultBranch: "main" }, "project/app": null };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
      readAs: "auto",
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

  test.skipIf(env.but === null)(
    "GitButler: a new branch in a fork still publishes to the fork",
    async () => {
      const fork = await butlerFork(env.root, "due-gb", "me/app");
      const head = await butlerBranch(fork.gb, env.root, "nb");
      let now = 0;
      const github = stubForge(FORK);
      const forge = cachedParentOf(github, { now: () => now });
      await forge.ask({ owner: "me", name: "app" }, signal);
      now = KNOWN_MS - 500;
      expect(await projectFork(fork.gb, forge.ask, signal)).not.toBeNull();
      now = KNOWN_MS + 500;
      const pushed = await runButWrite(
        fork.gb,
        { kind: "push", branch: "nb", force: false, acceptedLoss: [] },
        signal,
        forge.known,
      );
      expect(pushed).toEqual({ status: "done" });
      expect(ref(fork.fork, "refs/heads/nb")).toBe(head);
      expect(ref(fork.up, "refs/heads/nb")).toBeNull();
      expect(git(fork.gb, "config", "--get", "branch.nb.remote").trim()).toBe("origin");
      expect(github.asked).toEqual(["me/app"]);
    },
    60_000,
  );

  test.skipIf(env.but === null)(
    "GitButler, through the host: a push waiting behind a slow one publishes to the fork",
    async () => {
      const fork = await butlerFork(env.root, "due-host", "me/due-host");
      const heads: Record<string, string> = {};
      for (const name of ["nb0", "nb1"]) heads[name] = await butlerBranch(fork.gb, env.root, name);
      // The fork takes 3 s to accept a push: nb0's push holds the write queue that long.
      await writeFile(
        join(fork.fork, "hooks", "pre-receive"),
        "#!/bin/sh\ncat >/dev/null\nsleep 3\n",
      );
      await chmod(join(fork.fork, "hooks", "pre-receive"), 0o755);
      const pushOf = (branch: string) =>
        host.experimental_call("vcsAction", {
          path: fork.gb,
          readAs: "auto",
          action: { kind: "push", branch, force: false, acceptedLoss: [] },
          expected: { head: heads[branch]!, target: null },
        });
      clock.now = 0;
      clock.asked.length = 0;
      // nb0 asks GitHub at 0; its answer is due again at KNOWN_MS.
      const first = pushOf("nb0");
      await sleep(800);
      // nb1 asks just before then, and is answered from memory...
      clock.now = KNOWN_MS - 1_000;
      const second = pushOf("nb1");
      await sleep(800);
      // ...and acts after it, still waiting behind nb0.
      clock.now = KNOWN_MS + 1_000;
      expect(await first).toEqual({ status: "done" });
      expect(await second).toEqual({ status: "done" });
      for (const name of ["nb0", "nb1"]) {
        expect(ref(fork.fork, `refs/heads/${name}`)).toBe(heads[name]);
        expect(ref(fork.up, `refs/heads/${name}`)).toBeNull();
        expect(git(fork.gb, "config", "--get", `branch.${name}.remote`).trim()).toBe("origin");
      }
      expect(clock.asked).toEqual(["me/due-host"]);
    },
    60_000,
  );
});
