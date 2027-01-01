import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vite-plus/test";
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
});

async function withHome(run: (home: string) => Promise<void>) {
  const home = await mkdtemp(path.join(os.tmpdir(), "slopcop-home-"));
  await run(home);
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
