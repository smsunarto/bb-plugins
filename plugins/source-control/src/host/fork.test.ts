/**
 * The forge's word on forks (BBP-215): GitHub's answer for a repository,
 * read so that only a definite answer counts, remembered, and asked only of
 * remotes that could be a fork of the upstream.
 */
import { expect, test } from "vitest";
import type { Exec, RunResult } from "../forge/github.ts";
import { stubForge } from "../../test/forge.ts";
import { cachedParentOf, findFork, ghParentOf, UNKNOWN_MS, type ParentOf } from "./fork.ts";

const signal = new AbortController().signal;
const REPO = { owner: "me", name: "app" };

/** A `gh` that answers every call with `result`, logging its arguments. */
function gh(result: RunResult | Error): Exec & { calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = async (args) => {
    calls.push([...args]);
    if (result instanceof Error) throw result;
    return result;
  };
  return Object.assign(exec, { calls });
}
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });

test("GitHub's answer: a fork's parent and its default branch, null for none, undefined when it cannot say", async () => {
  const fork = gh(ok('[true,"project/app","main"]\n'));
  expect(await ghParentOf(fork)(REPO, signal)).toEqual({
    repo: { owner: "project", name: "app" },
    defaultBranch: "main",
  });
  expect(fork.calls[0]!.slice(0, 2)).toEqual(["api", "repos/me/app"]);
  expect(await ghParentOf(gh(ok("[false,null,null]")))(REPO, signal)).toBeNull();
  for (const unknown of [
    { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" },
    { code: 4, stdout: "", stderr: "gh auth login" },
    { code: 1, stdout: "", stderr: "", failure: "timeout" as const },
    ok("not json"),
    ok("[true,null,null]"),
    new Error("spawn gh ENOENT"),
  ])
    expect(await ghParentOf(gh(unknown))(REPO, signal)).toBeUndefined();
});

test("a definite answer is kept; an unanswered question waits UNKNOWN_MS before it is asked again", async () => {
  let now = 0;
  const answers: Awaited<ReturnType<ParentOf>>[] = [undefined, null];
  let asked = 0;
  const parentOf = cachedParentOf(
    async () => {
      asked += 1;
      return answers.shift();
    },
    () => now,
  );
  expect(await parentOf(REPO, signal)).toBeUndefined();
  expect(await parentOf(REPO, signal)).toBeUndefined();
  expect(asked).toBe(1);
  now += UNKNOWN_MS;
  expect(await parentOf({ owner: "ME", name: "App" }, signal)).toBeNull();
  expect(await parentOf(REPO, signal)).toBeNull();
  expect(asked).toBe(2);
});

test("only another GitHub remote is asked about, origin first, and only a fork of the upstream's repository counts", async () => {
  const remotes = new Map([
    ["mirror", "https://github.com/someone/app.git"],
    ["upstream", "git@github.com:project/app.git"],
    ["local", "/srv/app.git"],
    ["origin", "https://github.com/me/app.git"],
  ]);
  const forge = stubForge({
    "me/app": { parent: "else/app", defaultBranch: "main" },
    "someone/app": { parent: "Project/App", defaultBranch: "trunk" },
  });
  expect(await findFork(remotes, "upstream", forge, signal)).toEqual({
    fork: "mirror",
    upstream: "upstream",
    defaultBranch: "trunk",
  });
  expect(forge.asked).toEqual(["me/app", "someone/app"]);
  // An upstream that is not on GitHub asks nothing.
  const none = stubForge({});
  expect(await findFork(remotes, "local", none, signal)).toBeNull();
  expect(none.asked).toEqual([]);
});
