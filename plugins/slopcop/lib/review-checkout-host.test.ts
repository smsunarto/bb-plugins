import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { prepareCheckout, resolveSource } from "../host";

it("fetches a retained PR ref and verifies its SHA before adding the worktree", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "slopcop-checkout-"));
  const calls: string[][] = [];
  let checkout: { timeout?: number; env?: Record<string, string> } = {};
  const input = {
    source: root,
    path: path.join(root, "worktree"),
    ref: "refs/slopcop/thr_test",
    number: 1125,
    head: "3".repeat(40),
    base: "main",
  };
  try {
    const result = await prepareCheckout(
      input,
      new AbortController().signal,
      async (_, args, _signal, timeout, env) => {
        calls.push(args);
        if (args[0] === "worktree") checkout = { timeout, env };
        return args[0] === "rev-parse" ? input.head : "";
      },
    );
    expect(result.path).toBe(input.path);
    expect(calls).toEqual([
      [
        "fetch",
        "--no-tags",
        "origin",
        "+refs/pull/1125/head:refs/slopcop/thr_test",
        "+refs/heads/main:refs/remotes/origin/main",
      ],
      ["rev-parse", "refs/slopcop/thr_test"],
      ["worktree", "add", "--quiet", "--detach", input.path, input.head],
    ]);
    // A large LFS repository checks out pointers, with more than git's default deadline.
    expect(checkout.env).toEqual({ GIT_LFS_SKIP_SMUDGE: "1" });
    expect(checkout.timeout).toBeGreaterThan(120_000);
    expect(checkout.timeout).toBeLessThan(300_000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("removes a checkout that git did not finish, so a retry starts clean", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "slopcop-checkout-"));
  const input = {
    source: root,
    path: path.join(root, "worktree"),
    ref: "refs/slopcop/thr_test",
    number: 1125,
    head: "3".repeat(40),
    base: null,
  };
  const calls: string[][] = [];
  try {
    await expect(
      prepareCheckout(input, new AbortController().signal, async (_, args) => {
        calls.push(args);
        if (args[0] === "rev-parse") return input.head;
        if (args[0] === "worktree" && args[1] === "add") {
          // git wrote HEAD and some files before its deadline killed it.
          await mkdir(input.path, { recursive: true });
          await writeFile(path.join(input.path, ".git"), "gitdir: elsewhere\n");
          throw new Error("Command failed: git worktree add");
        }
        return "";
      }),
    ).rejects.toThrow("worktree add");
    await expect(readdir(input.path)).rejects.toThrow();
    expect(calls).toContainEqual(["update-ref", "-d", input.ref]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refuses a changed PR head without creating a worktree", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "slopcop-checkout-"));
  const calls: string[][] = [];
  try {
    await expect(
      prepareCheckout(
        {
          source: root,
          path: path.join(root, "worktree"),
          ref: "refs/slopcop/thr_test",
          number: 1125,
          head: "3".repeat(40),
        },
        new AbortController().signal,
        async (_, args) => {
          calls.push(args);
          return "4".repeat(40);
        },
      ),
    ).rejects.toThrow("PR head changed");
    expect(calls.some((args) => args[0] === "worktree" && args[1] === "add")).toBe(false);
    expect(calls).toContainEqual(["update-ref", "-d", "refs/slopcop/thr_test"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("drops the fetched ref when bb cancels the create mid-fetch", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "slopcop-checkout-"));
  const controller = new AbortController();
  const calls: string[][] = [];
  try {
    await expect(
      prepareCheckout(
        {
          source: root,
          path: path.join(root, "worktree"),
          ref: "refs/slopcop/thr_test",
          number: 1125,
          head: "3".repeat(40),
        },
        controller.signal,
        async (_, args, signal) => {
          calls.push(args);
          if (args[0] !== "fetch") return "";
          controller.abort();
          if (signal.aborted) throw new Error("aborted");
          return "";
        },
      ),
    ).rejects.toThrow("aborted");
    expect(calls[0]?.[0]).toBe("fetch");
    expect(calls.some((args) => args[0] === "worktree" && args[1] === "add")).toBe(false);
    expect(calls.at(-1)).toEqual(["update-ref", "-d", "refs/slopcop/thr_test"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function withHome(run: (home: string) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "slopcop-home-"));
  try {
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
async function fakeClone(dir: string, origin: string) {
  await mkdir(path.join(dir, ".git"), { recursive: true });
  await writeFile(
    path.join(dir, ".git", "config"),
    `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  );
}
const noGit = async () => {
  throw new Error("unexpected git call");
};
const signal = new AbortController().signal;

it("uses BB's project checkout when the machine has one", async () => {
  await withHome(async (home) => {
    await fakeClone(path.join(home, "rc"), "git@github.com:Argus-Labs/rampage-client.git");
    expect(
      await resolveSource(
        { remote: "https://github.com/Argus-Labs/rampage-client", preferred: "/srv/checkout" },
        signal,
        home,
        noGit,
      ),
    ).toEqual({ source: "/srv/checkout" });
  });
});

it("reuses a warm image's clone whose origin names the project remote", async () => {
  await withHome(async (home) => {
    await fakeClone(path.join(home, "other"), "git@github.com:Argus-Labs/world-engine.git");
    await fakeClone(path.join(home, "rc"), "git@github.com:Argus-Labs/rampage-client.git");
    await fakeClone(path.join(home, "git", "monorepo"), "https://github.com/argus-labs/monorepo/");
    expect(
      await resolveSource(
        { remote: "https://github.com/Argus-Labs/rampage-client.git", preferred: null },
        signal,
        home,
        noGit,
      ),
    ).toEqual({ source: path.join(home, "rc") });
    expect(
      await resolveSource(
        { remote: "git@github.com:Argus-Labs/monorepo.git", preferred: null },
        signal,
        home,
        noGit,
      ),
    ).toEqual({ source: path.join(home, "git", "monorepo") });
  });
});

it("partially clones a missing repository once and reuses it", async () => {
  await withHome(async (home) => {
    const remote = "https://github.com/Argus-Labs/world-engine.git";
    const calls: string[][] = [];
    const clone = async (dir: string, args: string[]) => {
      calls.push(args);
      await fakeClone(dir, remote);
      return "";
    };
    const first = await resolveSource({ remote, preferred: null }, signal, home, clone);
    expect(calls).toEqual([["clone", "--filter=blob:none", "--no-checkout", remote, "."]]);
    expect(first.source).toBe(
      path.join(home, ".slopcop", "sources", "github.com-argus-labs-world-engine"),
    );
    expect(await resolveSource({ remote, preferred: null }, signal, home, noGit)).toEqual(first);
  });
});

it("leaves no source behind when the clone fails", async () => {
  await withHome(async (home) => {
    await expect(
      resolveSource(
        { remote: "https://github.com/Argus-Labs/world-engine.git", preferred: null },
        signal,
        home,
        async () => {
          throw new Error("auth failed");
        },
      ),
    ).rejects.toThrow("auth failed");
    expect(await readdir(path.join(home, ".slopcop", "sources"))).toEqual([]);
  });
});
