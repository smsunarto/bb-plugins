/**
 * The watch signal, for both providers: a read keeps the checkout watched,
 * a real change says so once under the server's own name for the checkout,
 * and the host's own reads, ignored files, and git's churn say nothing.
 * Ported from `plugins/gitbutler/src/host/repository-state.test.ts`.
 */
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type {
  ExperimentalHostWatchListener,
  ExperimentalHostWatchOptions,
} from "@get-bb/plugin-sdk/host";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { WATCH_LEASE_MS } from "../contract/host.ts";
import { fakeBut } from "../../test/fake-but.ts";
import { isolate } from "../../test/isolate.ts";
import { buildRepos, git, type Repos } from "../../test/repos.ts";
import hostEntry from "./host.ts";
import { flushWatches, inside, realPathOf, treeIgnores, treePaths } from "./repository-state.ts";

const env = await isolate("source-control-watch");
let repos: Repos;

type Watch = { options: ExperimentalHostWatchOptions; listener: ExperimentalHostWatchListener };

/** A host whose watches are recorded, so a test plays the daemon's change events. */
function watchedHost() {
  const watches: Watch[] = [];
  let disposed = 0;
  const host = experimental_createHostEntryHarness(hostEntry, {
    experimental_watch: (options, listener) => {
      watches.push({ options, listener });
      return {
        dispose: async () => {
          disposed += 1;
        },
      };
    },
  });
  const at = (rootPath: string) => {
    const found = watches.findLast((watch) => watch.options.rootPath === rootPath);
    if (!found) throw new Error(`nothing watches ${rootPath}`);
    return found.listener;
  };
  return { host, watches, at, disposed: () => disposed };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 50));
let hosts: { experimental_dispose(): Promise<void> }[] = [];

beforeAll(async () => {
  repos = await buildRepos(env.root, env.but !== null);
}, 60_000);

afterEach(async () => {
  vi.useRealTimers();
  for (const host of hosts) await host.experimental_dispose();
  hosts = [];
});

afterAll(async () => {
  await env.cleanup();
});

const cases = [
  { provider: "git", path: () => repos.plain },
  ...(env.but === null ? [] : [{ provider: "gitbutler", path: () => repos.gitbutler! }]),
] as const;

if (env.but === null) {
  test.skip("GitButler provider: no `but` CLI on this machine, so its half is skipped", () => {});
}

describe.each(cases)("$provider provider", ({ provider, path }) => {
  /** The server's name for the checkout, which is not its real path. */
  const named = () => join(env.root, `linked-${provider}`);
  const commonDir = () => join(path(), ".git");

  beforeAll(async () => {
    await symlink(path(), named());
  });

  async function watching() {
    const watched = watchedHost();
    hosts.push(watched.host);
    const read = await watched.host.experimental_call("workspace", {
      path: named(),
      readAs: "auto",
    });
    expect(read.ok && read.value.state).toBe("workspace");
    // `workspace()` arms watches off the critical path; wait for background setup before asserting.
    await flushWatches();
    return watched;
  }

  test("a read watches the Git directory and the working tree, once", async () => {
    const { host, watches } = await watching();
    expect(watches.map(({ options }) => options.rootPath).sort()).toEqual(
      [commonDir(), path()].sort(),
    );
    const tree = watches.find(({ options }) => options.rootPath === path())!;
    expect(tree.options.ignoredPaths).toContain(".git");
    const repository = watches.find(({ options }) => options.rootPath === commonDir())!;
    // Git's object and reflog churn never wakes it.
    expect(repository.options.ignoredPaths).toEqual(expect.arrayContaining(["objects", "logs"]));

    await host.experimental_call("workspace", { path: named(), readAs: "auto" });
    expect(await host.experimental_call("renewWatch", { path: named() })).toEqual({
      watching: true,
    });
    expect(watches).toHaveLength(2);
  });

  test("editing a tracked file signals once, naming the checkout as the server did", async () => {
    const { host, at } = await watching();
    await writeFile(join(path(), "one.txt"), "edited in an editor\n");
    try {
      await at(path())({
        kind: "changed",
        changes: [{ path: join(path(), "one.txt"), type: "update" }],
      });
      await at(commonDir())({ kind: "changed", changes: [] });
      expect(host.experimental_getSignals()).toEqual([
        { signal: "checkoutChanged", payload: { paths: [named()] } },
      ]);
    } finally {
      git(path(), "checkout", "--quiet", "--", "one.txt");
    }
  });

  test("the host's own reads signal nothing", async () => {
    const { host, at } = await watching();
    await host.experimental_call("workspace", { path: named(), readAs: "auto" });
    await host.experimental_call("patches", {
      path: named(),
      readAs: "auto",
      source: { kind: "uncommitted" },
    });
    await host.experimental_call("patches", {
      path: named(),
      readAs: "auto",
      source: { kind: "commit", commitId: repos.unpushed },
    });
    await settled();
    await at(commonDir())({ kind: "changed", changes: [] });
    // The Git directory's own files are left to its watch.
    await at(path())({
      kind: "changed",
      changes: [{ path: join(path(), ".git", "index"), type: "update" }],
    });
    expect(host.experimental_getSignals()).toEqual([]);
  });

  test("an ignored file signals nothing, and an untracked one does", async () => {
    const { host, at } = await watching();
    await mkdir(join(path(), "build"), { recursive: true });
    await writeFile(join(path(), "build", "out.js"), "built\n");
    await writeFile(join(path(), "note.txt"), "a new file\n");
    try {
      await at(path())({
        kind: "changed",
        changes: [{ path: join(path(), "build", "out.js"), type: "create" }],
      });
      expect(host.experimental_getSignals()).toEqual([]);
      await at(path())({ kind: "changed", changes: [{ path: "note.txt", type: "create" }] });
      expect(host.experimental_getSignals()).toEqual([
        { signal: "checkoutChanged", payload: { paths: [named()] } },
      ]);
    } finally {
      await rm(join(path(), "build"), { recursive: true, force: true });
      await rm(join(path(), "note.txt"), { force: true });
    }
  });

  test("a ref moved by someone else signals", async () => {
    const { host, at } = await watching();
    git(path(), "update-ref", "refs/heads/elsewhere", "HEAD");
    try {
      await at(commonDir())({ kind: "changed", changes: [] });
      expect(host.experimental_getSignals()).toEqual([
        { signal: "checkoutChanged", payload: { paths: [named()] } },
      ]);
    } finally {
      git(path(), "update-ref", "-d", "refs/heads/elsewhere");
    }
  });

  test("a write signals the checkout it named", async () => {
    const { host, at } = await watching();
    const result = await host.experimental_call("vcsAction", {
      path: named(),
      readAs: "auto",
      action: { kind: "pull", accepted: null },
      expected: { head: null, target: repos.base },
    });
    expect(result).toEqual({ status: "upToDate" });
    expect(host.experimental_getSignals()).toEqual([
      { signal: "checkoutChanged", payload: { paths: [named()] } },
    ]);
    // The daemon's event for the same write finds nothing new.
    await at(commonDir())({ kind: "changed", changes: [] });
    expect(host.experimental_getSignals()).toHaveLength(1);
  });

  test("a stale write signals nothing", async () => {
    const { host } = await watching();
    const result = await host.experimental_call("vcsAction", {
      path: named(),
      readAs: "auto",
      action: { kind: "pull", accepted: null },
      expected: { head: null, target: "0".repeat(40) },
    });
    expect(result.status).toBe("conflict");
    expect(host.experimental_getSignals()).toEqual([]);
  });

  test("a lease runs out, and both its watches go", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { disposed } = await watching();
    vi.advanceTimersByTime(WATCH_LEASE_MS - 1);
    await Promise.resolve();
    expect(disposed()).toBe(0);
    vi.advanceTimersByTime(2);
    vi.useRealTimers();
    await settled();
    expect(disposed()).toBe(2);
  });

  test("a broken watch goes, and the next read arms a new one", async () => {
    const { host, watches, at, disposed } = await watching();
    await at(commonDir())({ kind: "watch-error", message: "gone" });
    await settled();
    // Its viewers go with it, so their working tree's watch goes too.
    expect(disposed()).toBe(2);
    await host.experimental_call("workspace", { path: named(), readAs: "auto" });
    await flushWatches();
    expect(watches).toHaveLength(4);
  });
});

test("renewing a checkout nobody read arms its watch; a path that is no checkout is not watched", async () => {
  const { host, watches } = watchedHost();
  hosts.push(host);
  expect(await host.experimental_call("renewWatch", { path: repos.plain })).toEqual({
    watching: true,
  });
  expect(watches).toHaveLength(2);
  expect(await host.experimental_call("renewWatch", { path: env.root })).toEqual({
    watching: false,
  });
});

test("a read that writes GitButler's state never wakes the server, even while it runs", async () => {
  // A GitButler workspace whose `but` writes its database as `status` reads.
  const workspace = join(env.root, "fake-workspace");
  git(env.root, "init", "--quiet", "--initial-branch=gitbutler/workspace", workspace);
  await writeFile(join(workspace, "file.txt"), "base\n");
  git(workspace, "add", "file.txt");
  git(workspace, "commit", "--quiet", "-m", "chore: base");
  const status = join(env.root, "status.json");
  await writeFile(
    status,
    JSON.stringify({ uncommittedChanges: [], stacks: [], upstreamState: null }),
  );
  const restore = await fakeBut(
    [
      `case "$1 $2" in`,
      `  "status --json") mkdir -p .git/gitbutler; date +%s%N >> .git/gitbutler/but.sqlite; sleep 0.4; cat '${status}' ;;`,
      `  *) echo '{}' ;;`,
      `esac`,
    ].join("\n"),
  );
  try {
    const { host, at } = watchedHost();
    hosts.push(host);
    await host.experimental_call("workspace", { path: workspace, readAs: "auto" });
    const listener = at(join(workspace, ".git"));
    await settled();

    // The daemon reports the read's own write before the read is done.
    const reading = host.experimental_call("workspace", { path: workspace, readAs: "auto" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await listener({ kind: "changed", changes: [] });
    expect(host.experimental_getSignals()).toEqual([]);
    await reading;
    await settled();
    await listener({ kind: "changed", changes: [] });
    expect(host.experimental_getSignals()).toEqual([]);

    // The same file written by someone else is a change.
    await writeFile(join(workspace, ".git", "gitbutler", "but.sqlite"), "elsewhere\n", {
      flag: "a",
    });
    await listener({ kind: "changed", changes: [] });
    expect(host.experimental_getSignals()).toHaveLength(1);
  } finally {
    await restore();
  }
});

/** A plain Git checkout of its own, so a test can change its files freely. */
async function freshRepo(name: string, files: Record<string, string>): Promise<string> {
  const repo = join(env.root, name);
  git(env.root, "init", "--quiet", "--initial-branch=main", repo);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(join(repo, file, ".."), { recursive: true });
    await writeFile(join(repo, file), content);
  }
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "-m", "chore: base");
  return repo;
}

test("disposing the host waits until every watch has stopped", async () => {
  let stopped = 0;
  const host = experimental_createHostEntryHarness(hostEntry, {
    experimental_watch: () => ({
      dispose: async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        stopped += 1;
      },
    }),
  });
  const read = await host.experimental_call("workspace", { path: repos.plain, readAs: "auto" });
  expect(read.ok).toBe(true);
  await flushWatches();
  await host.experimental_dispose();
  // The Git directory's watch and the working tree's.
  expect(stopped).toBe(2);
});

test("the working tree watch skips build directories git does not track", async () => {
  const repo = await freshRepo("tracked-build", { "dist/keep.txt": "kept\n", "one.txt": "one\n" });
  const { host, watches } = watchedHost();
  hosts.push(host);
  await host.experimental_call("workspace", { path: repo, readAs: "auto" });
  await flushWatches();
  const tree = watches.find(({ options }) => options.rootPath === repo)!;
  expect(tree.options.ignoredPaths).toEqual(
    expect.arrayContaining([
      ".git",
      "node_modules",
      "target",
      ".next",
      ".turbo",
      "build",
      "Library",
      "Temp",
      "Obj",
      "Logs",
      "Builds",
      ".venv",
      ".build",
      "DerivedData",
    ]),
  );
  // Tracked files live there, so its edits must still be seen.
  expect(tree.options.ignoredPaths).not.toContain("dist");
});

test("a rescan reads ignored directories again and restarts the tree watch with them", async () => {
  const repo = await freshRepo("rescanned", { "one.txt": "one\n" });
  const { host, watches, at, disposed } = watchedHost();
  hosts.push(host);
  await host.experimental_call("workspace", { path: repo, readAs: "auto" });
  await flushWatches();
  const before = watches.filter(({ options }) => options.rootPath === repo);
  expect(before).toHaveLength(1);
  expect(before[0]!.options.ignoredPaths).not.toContain("generated");

  await writeFile(join(repo, ".gitignore"), "generated/\n");
  await mkdir(join(repo, "generated"), { recursive: true });
  await writeFile(join(repo, "generated", "out.txt"), "out\n");
  await at(repo)({ kind: "rescan-required" });
  await settled();

  const after = watches.filter(({ options }) => options.rootPath === repo);
  expect(after).toHaveLength(2);
  expect(after[1]!.options.ignoredPaths).toContain("generated");
  expect(disposed()).toBe(1);
  // Dropped events may have hidden a change, so it still says so.
  expect(host.experimental_getSignals()).toEqual([
    { signal: "checkoutChanged", payload: { paths: [repo] } },
  ]);

  // Nothing new to skip on the next rescan: the watch stays as it is.
  await at(repo)({ kind: "rescan-required" });
  await settled();
  expect(watches.filter(({ options }) => options.rootPath === repo)).toHaveLength(2);
});

test("a real path that failed to resolve is asked again", async () => {
  const later = join(env.root, "created-later");
  expect(await realPathOf(later)).toBeNull();
  await mkdir(later);
  expect(await realPathOf(later)).toBe(later);
});

test("darwin path matching normalizes /private prefix and folds root case while keeping filename case", () => {
  expect(inside("/private/var/folders/Repo", "/var/folders/repo/src/App.tsx", "darwin")).toBe(true);
  expect(inside("/Users/Scott/Repo", "/Users/scott/repo-other/a.ts", "darwin")).toBe(false);
  expect(
    treePaths(
      "/private/var/folders/Repo",
      {
        kind: "changed",
        changes: [
          { path: "/var/folders/repo/src/App.tsx", type: "update" },
          { path: "/var/folders/repo/.git/index", type: "update" },
          { path: "/var/folders/repo-other/nope.ts", type: "update" },
        ],
      },
      "darwin",
    ),
  ).toEqual(["src/App.tsx"]);
});

test("treeIgnores returns null on failure/abort and sorts ignored directories shallowest-first", async () => {
  const repo = await freshRepo("shallow-ignores", { "one.txt": "one\n" });
  await writeFile(join(repo, ".gitignore"), "Library/\nAssets/Deep/Nested/Cache/\n");
  await mkdir(join(repo, "Library"), { recursive: true });
  await writeFile(join(repo, "Library", "a.bin"), "x");
  await mkdir(join(repo, "Assets", "Deep", "Nested", "Cache"), { recursive: true });
  await writeFile(join(repo, "Assets", "Deep", "Nested", "Cache", "b.bin"), "y");
  const ignores = await treeIgnores(repo, new AbortController().signal);
  expect(ignores).not.toBeNull();
  const libIdx = ignores!.indexOf("Library");
  const deepIdx = ignores!.indexOf("Assets/Deep/Nested/Cache");
  expect(libIdx).toBeGreaterThan(-1);
  expect(deepIdx).toBeGreaterThan(libIdx);
  // Aborted / failed scan returns null so recursive watch is skipped rather than armed with only [".git"].
  expect(await treeIgnores(repo, AbortSignal.abort())).toBeNull();
});
