/**
 * GitHub's word on forks (BBP-215): its answer for a repository, read so
 * that only a definite answer counts, bounded, remembered for a while, and
 * asked only about `origin`.
 */
import { expect, test } from "vite-plus/test";
import { githubRepo } from "../core/ids.ts";
import type { Exec, RunResult } from "../forge/github.ts";
import { stubForge, type Parents } from "../../test/forge.ts";
import {
  cachedParentOf,
  findFork,
  ghParentOf,
  KNOWN_MS,
  primed,
  RETRY_MS,
  UNKNOWN_MS,
  type ForgeParent,
  type ParentOf,
} from "./fork.ts";

const signal = new AbortController().signal;
const REPO = { owner: "me", name: "app" };
const PARENT: ForgeParent = { repo: { owner: "project", name: "app" }, defaultBranch: "main" };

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

test("GitHub's answer, from github.com: a fork's parent and its default branch, null for none, undefined when it cannot say", async () => {
  const fork = gh(ok('[true,"project/app","main"]\n'));
  expect(await ghParentOf(fork)(REPO, signal)).toEqual(PARENT);
  expect(fork.calls[0]!.slice(0, 4)).toEqual(["api", "--hostname", "github.com", "repos/me/app"]);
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

test("names a remote URL gives are ones GitHub could hold", () => {
  expect(githubRepo("git@github.com:me/app.git")).toEqual(REPO);
  for (const url of [
    "git@github.com:../user",
    "git@github.com:me/app?x",
    "https://github.com/./app",
    "https://github.com.evil.com/me/app",
  ])
    expect(githubRepo(url)).toBeNull();
});

/** A forge answering from `answers` in turn, counting its questions; `hang` never answers. */
function turns(...answers: (ForgeParent | null | undefined | "hang")[]) {
  let asked = 0;
  const parentOf: ParentOf = (_repo, bound) => {
    asked += 1;
    const answer = answers.shift();
    if (answer !== "hang") return Promise.resolve(answer);
    return new Promise((resolve) => bound.addEventListener("abort", () => resolve(undefined)));
  };
  return { parentOf, asked: () => asked };
}

test("a definite answer is kept for KNOWN_MS; a refusal is asked again after UNKNOWN_MS", async () => {
  let now = 0;
  const forge = turns(undefined, PARENT, null);
  const parentOf = cachedParentOf(forge.parentOf, { now: () => now }).ask;
  expect(await parentOf(REPO, signal)).toBeUndefined();
  now += UNKNOWN_MS - 1;
  expect(await parentOf(REPO, signal)).toBeUndefined();
  now += 1;
  expect(await parentOf({ owner: "ME", name: "App" }, signal)).toEqual(PARENT);
  now += KNOWN_MS - 1;
  expect(await parentOf(REPO, signal)).toEqual(PARENT);
  expect(forge.asked()).toBe(2);
  // A project can rename its default branch, or a fork its parent.
  now += 1;
  expect(await parentOf(REPO, signal)).toBeNull();
  expect(forge.asked()).toBe(3);
});

test("a question that never answers gives up within its bound, and is asked again after RETRY_MS", async () => {
  let now = 0;
  const forge = turns("hang", PARENT);
  const parentOf = cachedParentOf(forge.parentOf, { now: () => now, timeoutMs: 50 }).ask;
  const start = performance.now();
  expect(await parentOf(REPO, signal)).toBeUndefined();
  expect(performance.now() - start).toBeLessThan(1_000);
  now += RETRY_MS - 1;
  expect(await parentOf(REPO, signal)).toBeUndefined();
  now += 1;
  expect(await parentOf(REPO, signal)).toEqual(PARENT);
});

test("callers asking at once share one question, and one who gives up leaves no answer behind", async () => {
  let answer: (value: ForgeParent) => void = () => {};
  let asked = 0;
  const parentOf = cachedParentOf(() => {
    asked += 1;
    return new Promise((resolve) => (answer = resolve));
  }).ask;
  const cancel = new AbortController();
  const leaving = parentOf(REPO, cancel.signal);
  const staying = parentOf(REPO, signal);
  cancel.abort();
  expect(await leaving).toBeUndefined();
  answer(PARENT);
  expect(await staying).toEqual(PARENT);
  expect(await parentOf(REPO, signal)).toEqual(PARENT);
  expect(asked).toBe(1);
  // One who had given up before asking is answered nothing, and puts no question to GitHub.
  const other = { owner: "me", name: "other" };
  expect(await parentOf(other, AbortSignal.abort())).toBeUndefined();
  expect(asked).toBe(1);
});

test("known reads only what is remembered: nothing is asked, and a definite answer stands past its time", async () => {
  let now = 0;
  let answer: (value: ForgeParent) => void = () => {};
  let asked = 0;
  const forge = cachedParentOf(
    () => {
      asked += 1;
      return new Promise((resolve) => (answer = resolve));
    },
    { now: () => now },
  );
  // Never asked, or asked and not yet answered: GitHub cannot say.
  expect(await forge.known(REPO, signal)).toBeUndefined();
  const asking = forge.ask(REPO, signal);
  expect(await forge.known(REPO, signal)).toBeUndefined();
  answer(PARENT);
  await asking;
  expect(await forge.known({ owner: "ME", name: "app" }, signal)).toEqual(PARENT);
  // Its time decides only when GitHub is asked again.
  now += KNOWN_MS;
  expect(await forge.known(REPO, signal)).toEqual(PARENT);
  expect(asked).toBe(1);
});

test("a question that cannot say leaves the last definite answer standing; a newer definite one replaces it", async () => {
  let now = 0;
  const forge = turns(PARENT, "hang", undefined, null);
  const { ask, known } = cachedParentOf(forge.parentOf, { now: () => now, timeoutMs: 50 });
  expect(await ask(REPO, signal)).toEqual(PARENT);
  now += KNOWN_MS;
  // Timed out, then refused: still the fork it was.
  expect(await ask(REPO, signal)).toEqual(PARENT);
  now += RETRY_MS;
  expect(await ask(REPO, signal)).toEqual(PARENT);
  expect(await known(REPO, signal)).toEqual(PARENT);
  // A caller who gives up meanwhile is answered with it too.
  now += UNKNOWN_MS;
  expect(await ask(REPO, AbortSignal.abort())).toEqual(PARENT);
  expect(await ask(REPO, signal)).toBeNull();
  expect(await known(REPO, signal)).toBeNull();
  expect(forge.asked()).toBe(4);
});

test("a write acts on what its own question found, without asking again", async () => {
  let now = 0;
  const forge = turns(PARENT, null);
  const cache = cachedParentOf(forge.parentOf, { now: () => now });
  const write = primed(cache);
  expect(await write.ask(REPO, signal)).toEqual(PARENT);
  // GitHub answers another write differently while this one waits.
  now += KNOWN_MS;
  expect(await cache.ask(REPO, signal)).toBeNull();
  expect(await write.answered(REPO, signal)).toEqual(PARENT);
  expect(forge.asked()).toBe(2);
});

test("a write's answer for a repository its question did not ask about is GitHub cannot say, whatever the forge remembers", async () => {
  const OTHER = { owner: "me", name: "other" };
  const cache = cachedParentOf(
    stubForge({ "me/other": { parent: "project/app", defaultBranch: "main" } }),
  );
  expect(await cache.ask(OTHER, signal)).toEqual(PARENT);
  expect(await cache.known(OTHER, signal)).toEqual(PARENT);
  expect(await primed(cache).answered(OTHER, signal)).toBeUndefined();
});

test("only origin is asked about, and only a fork of the tracked remote's repository counts", async () => {
  const remotes = new Map([
    ["alice", "https://github.com/alice/app.git"],
    ["upstream", "git@github.com:project/app.git"],
    ["local", "/srv/app.git"],
    ["origin", "https://github.com/me/app.git"],
  ]);
  const forge = stubForge({
    "me/app": { parent: "project/app", defaultBranch: "trunk" },
    "alice/app": { parent: "project/app", defaultBranch: "main" },
  });
  expect(await findFork(remotes, "upstream", forge, signal)).toEqual({
    upstream: "upstream",
    defaultBranch: "trunk",
  });
  expect(forge.asked).toEqual(["me/app"]);
  // origin a fork of another repository, or one GitHub cannot say about: none, whatever alice is.
  const notForks: Parents[] = [{ "me/app": { parent: "else/app", defaultBranch: "main" } }, {}];
  for (const parents of notForks) {
    const other = stubForge({
      ...parents,
      "alice/app": { parent: "project/app", defaultBranch: "main" },
    });
    expect(await findFork(remotes, "upstream", other, signal)).toBeNull();
    expect(other.asked).toEqual(["me/app"]);
  }
  // No question when the branch tracks origin, a remote off GitHub, or there is no origin on GitHub.
  const none = stubForge({});
  expect(await findFork(remotes, "origin", none, signal)).toBeNull();
  expect(await findFork(remotes, "local", none, signal)).toBeNull();
  const noOrigin = new Map([...remotes].filter(([name]) => name !== "origin"));
  expect(await findFork(noOrigin, "upstream", none, signal)).toBeNull();
  expect(none.asked).toEqual([]);
});

test("cachedParentOf clears in-flight tracking when inner rejects so later calls recover", async () => {
  let calls = 0;
  const forge = cachedParentOf(async () => {
    calls += 1;
    if (calls === 1) throw new Error("boom");
    return PARENT;
  });
  await expect(forge.ask(REPO, signal)).rejects.toThrow("boom");
  expect(await forge.ask(REPO, signal)).toEqual(PARENT);
  expect(calls).toBe(2);
});
