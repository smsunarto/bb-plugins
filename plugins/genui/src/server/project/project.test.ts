import { describe, expect, it } from "vite-plus/test";
import type { ChangesView } from "../../core/components/project/project";
import { createProjectSource, createSnapshots } from "../../../test/server";
import { diffQuery, problemFailure } from "./diff";
import { fitChanges, snapshotKey } from "./snapshots";
import { MAX_SUBTHREADS } from "./thread-rows";

type Fake = Record<string, Record<string, (args: never) => unknown>>;

/** A list's arguments without the signal every read carries. */
const asked = (args: object) => {
  const { signal: _, ...rest } = args as { signal?: AbortSignal };
  return rest;
};

/**
 * `bb.sdk.plugins.callRpc` for Source Control, answering from
 * `reads` and parsing each answer with the caller's schema as bb does.
 */
function pluginReads(reads: Record<string, (input: never) => unknown>) {
  return {
    callRpc: async ({
      pluginId,
      method,
      input,
      outputSchema,
    }: {
      pluginId: string;
      method: string;
      input: never;
      outputSchema: { parse(value: unknown): unknown };
    }) => {
      const read = reads[`${pluginId}.${method}`];
      if (read === undefined) throw new Error(`no fake for ${pluginId}.${method}`);
      return outputSchema.parse(await read(input));
    },
  };
}

/** A BB with threads in two projects and one checkout; only what source.ts calls. */
function fakeBb(overrides: Fake = {}) {
  const calls: { method: string; args: unknown }[] = [];
  const kv = new Map<string, unknown>();
  const threads: Record<string, object> = {
    thr_mine00: {
      id: "thr_mine00",
      projectId: "proj_a",
      environmentId: "env_a",
      deletedAt: null,
      parentThreadId: null,
    },
    thr_child0: {
      ...thread("thr_child0", "proj_a", "active", "thr_mine00"),
      hasPendingInteraction: true,
    },
    thr_other0: thread("thr_other0", "proj_b", "idle"),
    // A subthread the parent spawned in another project.
    thr_away00: thread("thr_away00", "proj_b", "idle", "thr_mine00"),
    thr_gone00: { ...thread("thr_gone00", "proj_a", "idle", "thr_mine00"), deletedAt: 30 },
    // An idle orchestrator whose two workers (one a hidden workflow step) still run.
    thr_idle00: thread("thr_idle00", "proj_a", "idle"),
    thr_work01: thread("thr_work01", "proj_a", "active", "thr_idle00"),
    thr_work02: { ...thread("thr_work02", "proj_a", "active", "thr_idle00"), visibility: "hidden" },
    // BB fails every read of its message and interactions.
    thr_broken: thread("thr_broken", "proj_a", "idle"),
    // bb harness threads: no environment of their own, work in the ones they made or had attached.
    thr_harn00: {
      id: "thr_harn00",
      projectId: "proj_a",
      environmentId: null,
      workEnvironmentIds: ["env_work", "env_old"],
      deletedAt: null,
      parentThreadId: null,
    },
    thr_harn01: {
      id: "thr_harn01",
      projectId: "proj_a",
      environmentId: null,
      workEnvironmentIds: ["env_wait"],
      deletedAt: null,
      parentThreadId: null,
    },
    thr_harn02: {
      id: "thr_harn02",
      projectId: "proj_a",
      environmentId: null,
      workEnvironmentIds: [],
      deletedAt: null,
      parentThreadId: null,
    },
  };
  const outputs: Record<string, string | null> = {
    thr_child0: "Built `Orbit.app` on **feat/399**.\n\nWaiting for the install receipt.",
    thr_other0: "Merged the other project's fix.",
    thr_away00: "Ported the runtime.",
    thr_idle00: null,
  };
  const interactions: Record<string, object[]> = {
    thr_child0: [
      {
        id: "pi_1",
        createdAt: 40,
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "q",
              prompt: "Install feat/399 or main?",
              allowFreeText: true,
              multiSelect: false,
              options: [
                { label: "feat/399", value: "a" },
                { label: "main", value: "b" },
              ],
            },
          ],
        },
        status: "pending",
        threadId: "thr_child0",
        turnId: "turn_1",
      },
    ],
    thr_other0: [
      {
        id: "pi_2",
        createdAt: 1,
        payload: { kind: "plugin", title: "Approve the deploy" },
        status: "pending",
      },
    ],
  };
  let now = 1;
  const files = [
    {
      path: "src/a.ts",
      previousPath: null,
      kind: "modified",
      additions: 3,
      deletions: 1,
      binary: false,
      untracked: false,
    },
    {
      path: "src/b.ts",
      previousPath: "old/b.ts",
      kind: "renamed",
      additions: 0,
      deletions: 0,
      binary: false,
      untracked: false,
    },
    {
      path: "logo.png",
      previousPath: null,
      kind: "added",
      additions: 0,
      deletions: 0,
      binary: true,
      untracked: true,
    },
  ];
  const sdk = {
    threads: {
      get: async ({ threadId }: { threadId: string }) => {
        calls.push({ method: "threads.get", args: threadId });
        if (!(threadId in threads)) throw new Error("404");
        return threads[threadId];
      },
      // BB's list: filter by parent or an explicit set of IDs. Hidden rows are opt-in.
      list: async (args: {
        parentThreadId?: string;
        threadIds?: string[];
        includeHidden?: boolean;
        limit: number;
      }) => {
        calls.push({ method: "threads.list", args: asked(args) });
        return Object.values(threads)
          .filter((entry) => {
            const listed = entry as {
              id: string;
              parentThreadId: string | null;
              visibility?: string;
            };
            if (!args.includeHidden && listed.visibility === "hidden") return false;
            return args.threadIds
              ? args.threadIds.includes(listed.id)
              : listed.parentThreadId === args.parentThreadId;
          })
          .slice(0, args.limit);
      },
      listRunning: async () => {
        calls.push({ method: "threads.listRunning", args: null });
        return ["thr_child0", "thr_work01", "thr_work02"].map((id) => ({ id, hostId: null }));
      },
      output: async ({ threadId }: { threadId: string }) => {
        calls.push({ method: "threads.output", args: threadId });
        if (threadId === "thr_broken") throw new Error("500");
        return { output: outputs[threadId] ?? null };
      },
      interactions: {
        list: async ({ threadId }: { threadId: string }) => {
          calls.push({ method: "interactions.list", args: threadId });
          if (threadId === "thr_broken") throw new Error("500");
          return interactions[threadId] ?? [];
        },
      },
      defaultExecutionOptions: async () => ({ model: "opus", reasoningLevel: "high" }),
      // The running child's latest event is newer than its updatedAt (10).
      events: { list: async () => [{ createdAt: 50 }] },
    },
    providers: {
      list: async () => {
        calls.push({ method: "providers.list", args: null });
        return [{ id: "claude-code", displayName: "Claude Code", logoUrl: null }];
      },
    },
    projects: {
      get: async ({ projectId }: { projectId: string }) => {
        calls.push({ method: "projects.get", args: projectId });
        if (projectId !== "proj_b") throw new Error("404");
        return { id: "proj_b", name: "world-engine" };
      },
    },
    environments: {
      get: async ({ environmentId }: { environmentId: string }) => {
        calls.push({ method: "environments.get", args: environmentId });
        const status = environmentId === "env_wait" ? "creating" : "ready";
        return {
          id: environmentId,
          status,
          isGitRepo: true,
          mergeBaseBranch: null,
          defaultBranch: "main",
          branchName: "feat",
        };
      },
    },
    plugins: pluginReads({
      "source-control.checkoutStatus": (args: unknown) => {
        calls.push({ method: "checkoutStatus", args });
        return {
          ok: true,
          value: {
            state: "read",
            head: { kind: "branch", name: "feat", sha: "f".repeat(40) },
            defaultBranch: "main",
            base: "main",
            uncommitted: { files: 0, additions: 0, deletions: 0 },
            mergeBase: {
              ahead: 1,
              behind: 2,
              commits: [{ sha: "abc1234def", subject: "Fix", author: "Ana", authoredAt: 5 }],
            },
          },
        };
      },
      "source-control.checkoutFiles": (args: unknown) => {
        calls.push({ method: "files", args });
        // Each read sees a newer state, so a kept snapshot is told apart from a fresh read.
        now += 1;
        return {
          ok: true,
          value: {
            files: files.map((file) =>
              Object.assign(structuredClone(file), { additions: file.additions * now }),
            ),
            patches: [
              {
                path: "src/a.ts",
                kind: "modified",
                previousPath: null,
                patch: "@@ -1 +1 @@\n-a\n+b",
                truncated: false,
              },
            ],
            truncated: false,
          },
        };
      },
      "source-control.checkoutPatches": (args: { files: { path: string }[] }) => {
        calls.push({ method: "patches", args });
        return {
          ok: true,
          value: {
            patches: args.files.map(({ path }) => ({
              path,
              patch: `@@ ${path}`,
              truncated: false,
            })),
          },
        };
      },
    }),
    ...overrides,
  };
  const storage = {
    get: async (key: string) => kv.get(key) as never,
    set: async (key: string, value: unknown) => void kv.set(key, structuredClone(value)),
  };
  const source = createProjectSource({ sdk }, storage);
  return { source, calls, kv, threads, sdk };
}

function thread(
  id: string,
  projectId: string,
  status: string,
  parentThreadId: string | null = null,
) {
  return {
    id,
    projectId,
    parentThreadId,
    title: null,
    titleFallback: "First message",
    runtime: { displayStatus: status },
    archivedAt: null,
    deletedAt: null,
    providerId: "claude-code",
    updatedAt: 10,
  };
}

describe("Changes", () => {
  it("compares the branch with the default branch, all changes included", async () => {
    const { source, calls } = fakeBb();
    const view = await source.changes("thr_mine00", { kind: "branch" }, null, null);
    expect(calls.find((call) => call.method === "files")?.args).toMatchObject({
      target: { kind: "branch", base: "main" },
    });
    expect(view).toMatchObject({
      ok: true,
      scope: { kind: "branch", branch: "feat", base: "main", onBase: false },
      stored: false,
    });
    if (!view.ok) return;
    expect(view.files.map((file) => [file.path, file.diff])).toEqual([
      ["src/a.ts", "inline"],
      ["src/b.ts", "on-demand"],
      ["logo.png", "binary"],
    ]);
  });

  it("keeps a renamed file when the filter names where it came from", async () => {
    const { source } = fakeBb();
    const view = await source.changes("thr_mine00", { kind: "branch" }, ["old"], null);
    expect(view.ok && view.files.map((file) => file.path)).toEqual(["src/b.ts"]);
  });

  it("shows a kept snapshot until refreshed, with the on-demand patches kept beside the inline ones", async () => {
    const { source, calls } = fakeBb();
    const keep = { blockKey: "bb.genui.state:msg#ui#0", refresh: false };
    const first = await source.changes("thr_mine00", { kind: "uncommitted" }, null, keep);
    const again = await source.changes("thr_mine00", { kind: "uncommitted" }, null, keep);
    expect(again).toEqual(first);
    expect(first.ok && first.patches.map((patch) => patch.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(first.ok && first.livePatches).toBe(false);
    expect(calls.filter((call) => call.method === "files")).toHaveLength(1);
    const refreshed = await source.changes("thr_mine00", { kind: "uncommitted" }, null, {
      ...keep,
      refresh: true,
    });
    expect(refreshed.ok && refreshed.files[0]!.additions).not.toBe(
      first.ok && first.files[0]!.additions,
    );
    // The refresh replaced what later renders show.
    expect(await source.changes("thr_mine00", { kind: "uncommitted" }, null, keep)).toEqual(
      refreshed,
    );
  });

  // 200 changed files come in batches of 25; the first ten patches arrive inline.
  it.each([
    [80_000, 1],
    [10_000, 1],
    [2_000, 5],
    [100, 8],
  ])(
    "stops asking for patches of %i bytes once a snapshot is full: %i reads",
    async (size, reads) => {
      const { source, sdk } = fakeBb();
      const list = Array.from({ length: 200 }, (_, index) => ({
        path: `f${String(index).padStart(3, "0")}.ts`,
        previousPath: null,
        kind: "modified",
        additions: 1,
        deletions: 1,
        binary: false,
        untracked: false,
      }));
      const patchOf = ({ path }: { path: string }) => ({
        path,
        patch: "x".repeat(size),
        truncated: false,
      });
      let asked = 0;
      const other = sdk.plugins.callRpc;
      const checkout = pluginReads({
        "source-control.checkoutFiles": () => ({
          ok: true,
          value: {
            files: list,
            // oxlint-disable-next-line oxc/no-map-spread -- a fresh patch per file
            patches: list.slice(0, 10).map((file) => ({
              ...patchOf(file),
              patch: "x".repeat(200),
              kind: "modified",
              previousPath: null,
            })),
            truncated: false,
          },
        }),
        "source-control.checkoutPatches": ({ files }: { files: { path: string }[] }) => {
          asked += 1;
          return { ok: true, value: { patches: files.map(patchOf) } };
        },
      }).callRpc;
      sdk.plugins.callRpc = (call) =>
        call.method === "checkoutStatus" ? other(call) : checkout(call);
      const view = await source.changes("thr_mine00", { kind: "uncommitted" }, null, {
        blockKey: "full",
        refresh: false,
      });
      if (!view.ok) throw new Error(view.message);
      expect(asked).toBe(reads);
      expect(view.patches.slice(0, 11).map((patch) => patch.path)).toEqual(
        list.slice(0, 11).map((file) => file.path),
      );
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(240_000);
    },
  );

  it("coalesces cold reads for a kept block", async () => {
    const { source, calls } = fakeBb();
    const read = () =>
      source.changes("thr_mine00", { kind: "uncommitted" }, null, {
        blockKey: "a",
        refresh: false,
      });
    const [first, second] = await Promise.all([read(), read()]);
    expect(first.ok).toBe(true);
    expect(first).toEqual(second);
    expect(calls.filter((call) => call.method === "files")).toHaveLength(1);
  });

  it.each(["loading", "saving"])(
    "keeps a refresh ahead of an older snapshot still %s",
    async (phase) => {
      const { source, kv } = fakeBb();
      const base = await source.commits("thr_mine00", null);
      if (!base.ok) throw new Error("expected a commit list");
      let enter!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let firstWrite = true;
      const snapshots = createSnapshots({
        get: async (key) => kv.get(key) as never,
        set: async (key, value) => {
          if (phase === "saving" && firstWrite) {
            firstWrite = false;
            enter();
            await hold;
          }
          kv.set(key, value);
        },
      });
      const old = snapshots.commits("key", "thread", false, async () => {
        if (phase === "loading") {
          enter();
          await hold;
        }
        return { ...base, stored: true, head: "older" };
      });
      await started;
      const newer = { ...base, stored: true, head: "newer" };
      const refresh = snapshots.commits("key", "thread", true, async () => newer);
      if (phase === "loading") expect(await refresh).toEqual(newer);
      release();
      await Promise.all([old, refresh]);
      expect(await snapshots.commits("key", "thread", false, async () => base)).toEqual(newer);
    },
  );

  it("never keeps a commit's changes: a commit cannot change", async () => {
    const { source, kv } = fakeBb();
    const view = await source.changes("thr_mine00", { kind: "commit", sha: "abc1234" }, null, {
      blockKey: "b",
      refresh: false,
    });
    expect(view).toMatchObject({
      ok: true,
      stored: false,
      scope: { kind: "commit", sha: "abc1234def", subject: "Fix" },
    });
    expect(kv.size).toBe(0);
  });

  it("reads a harness thread's changes from its first ready work environment", async () => {
    const { source, calls } = fakeBb();
    const view = await source.changes("thr_harn00", { kind: "uncommitted" }, null, null);
    expect(view.ok).toBe(true);
    // Read once: the ready check's record also carries the git metadata.
    expect(
      calls.filter((call) => call.method === "environments.get").map((call) => call.args),
    ).toEqual(["env_work"]);
    expect(calls.find((call) => call.method === "checkoutStatus")?.args).toMatchObject({
      environmentId: "env_work",
    });
  });

  it("says a harness thread's checkout is still being set up, and that one it can't use is none", async () => {
    for (const [threadId, reason] of [
      ["thr_harn01", "pending"],
      ["thr_harn02", "no-environment"],
    ] as const) {
      const { source, calls } = fakeBb();
      expect(await source.changes(threadId, { kind: "uncommitted" }, null, null)).toMatchObject({
        ok: false,
        reason,
      });
      expect(calls.some((call) => call.method === "checkoutStatus")).toBe(false);
    }
  });

  it("says bb couldn't read a harness thread's work environment, rather than that it has none", async () => {
    const { source } = fakeBb({
      environments: {
        get: async () => {
          throw new Error("503 Service Unavailable");
        },
      },
    });
    expect(await source.changes("thr_harn00", { kind: "uncommitted" }, null, null)).toEqual({
      ok: false,
      reason: "unavailable",
      message: "BB couldn't read the environment this thread works in: 503 Service Unavailable",
    });
  });

  it("says why there is nothing to show", async () => {
    expect(
      await fakeBb().source.changes("thr_nobody", { kind: "branch" }, null, null),
    ).toMatchObject({ ok: false, reason: "not-found" });
    expect(await fakeBb().source.changes("../etc", { kind: "branch" }, null, null)).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(problemFailure({ kind: "host-offline", host: "laptop" })).toEqual({
      ok: false,
      reason: "unavailable",
      message: "laptop is offline",
    });
    expect(
      problemFailure({ kind: "moved", detail: "This thread's environment is creating." }),
    ).toMatchObject({ reason: "no-environment" });
    expect(problemFailure({ kind: "failed", detail: "git failed." })).toEqual({
      ok: false,
      reason: "unavailable",
      message: "git failed.",
    });
  });

  it("refuses patch paths that leave the repository", async () => {
    const { source, calls } = fakeBb();
    for (const path of ["/etc/passwd", "src/../../x", ""]) {
      expect(await source.patches("thr_mine00", { kind: "branch" }, [path])).toMatchObject({
        ok: false,
        reason: "invalid",
      });
    }
    expect(calls.some((call) => call.method === "patches")).toBe(false);
  });
});

describe("diff queries", () => {
  it("asks only for uncommitted work on the default branch itself and on an unborn branch", () => {
    expect(
      diffQuery(
        { kind: "branch" },
        { kind: "branch", name: "main", sha: "f".repeat(40) },
        "main",
        [],
      ),
    ).toMatchObject({
      query: { kind: "uncommitted" },
      scope: { onBase: true },
    });
    expect(
      diffQuery({ kind: "branch" }, { kind: "unborn", name: "main" }, "main", []),
    ).toMatchObject({
      query: { kind: "uncommitted" },
      scope: { kind: "uncommitted", unborn: true },
    });
    expect(
      diffQuery({ kind: "branch" }, { kind: "detached", sha: "abcdef1234" }, "main", []),
    ).toMatchObject({
      query: { kind: "branch", base: "main" },
      scope: { kind: "branch", branch: null, head: "abcdef1" },
    });
  });
});

describe("Threads", () => {
  it("lists the thread's subthreads in every project, with provider and model, and leaves out deleted ones", async () => {
    const { source, calls } = fakeBb();
    const view = await source.threads("thr_mine00", null);
    expect(calls.find((call) => call.method === "threads.list")?.args).toEqual({
      parentThreadId: "thr_mine00",
      limit: MAX_SUBTHREADS + 1,
    });
    expect(view).toMatchObject({
      ok: true,
      mode: "subthreads",
      truncated: false,
      threads: [
        {
          found: true,
          id: "thr_child0",
          title: "First message",
          status: "active",
          model: "opus",
          provider: { name: "Claude Code" },
          project: null,
          updatedAt: 50,
        },
        {
          found: true,
          id: "thr_away00",
          status: "idle",
          project: { id: "proj_b", name: "world-engine" },
          lastMessage: { text: "Ported the runtime." },
        },
      ],
    });
  });

  it("lists at most MAX_SUBTHREADS subthreads and says there were more", async () => {
    const { source, threads, calls } = fakeBb();
    for (let index = 0; index < MAX_SUBTHREADS + 5; index += 1) {
      const id = `thr_many${String(index).padStart(3, "0")}`;
      threads[id] = thread(id, index % 2 === 0 ? "proj_a" : "proj_b", "idle", "thr_mine00");
    }
    const view = await source.threads("thr_mine00", null);
    expect(view.ok && view.threads).toHaveLength(MAX_SUBTHREADS);
    expect(view.ok && view.truncated).toBe(true);
    expect(calls.filter((call) => call.method === "providers.list")).toHaveLength(1);
  });

  it("shows a named thread in another project like one in this project", async () => {
    const view = await fakeBb().source.threads("thr_mine00", ["thr_other0"]);
    expect(view.ok && view.threads).toMatchObject([
      {
        found: true,
        id: "thr_other0",
        status: "idle",
        lastMessage: { text: "Merged the other project's fix." },
        pending: { kind: "request" },
        needsInput: true,
      },
    ]);
  });

  it("names another project with one read a minute, and labels it without a name when BB can't read it", async () => {
    const { source, calls, threads } = fakeBb();
    threads.thr_lost00 = thread("thr_lost00", "proj_gone", "idle");
    const view = await source.threads("thr_mine00", [
      "thr_other0",
      "thr_away00",
      "thr_lost00",
      "thr_idle00",
    ]);
    expect(view.ok && view.threads.map((entry) => entry.found && entry.project)).toEqual([
      { id: "proj_b", name: "world-engine" },
      { id: "proj_b", name: "world-engine" },
      { id: "proj_gone", name: null },
      null,
    ]);
    await source.threads("thr_mine00", ["thr_other0"]);
    expect(
      calls.filter((call) => call.method === "projects.get" && call.args === "proj_b"),
    ).toHaveLength(1);
  });

  it("answers not found for unknown, deleted and malformed ids alike", async () => {
    const { source, calls } = fakeBb();
    const view = await source.threads("thr_mine00", [
      "thr_child0",
      "thr_nobody",
      "thr_gone00",
      "<script>",
    ]);
    expect(view.ok && view.threads).toMatchObject([
      { found: true, id: "thr_child0" },
      { found: false, id: "thr_nobody" },
      { found: false, id: "thr_gone00" },
      { found: false, id: "<script>" },
    ]);
    // A deleted thread's message and interactions are never read.
    expect(calls.filter((call) => call.args === "thr_gone00").map((call) => call.method)).toEqual([
      "threads.get",
    ]);
  });

  it("says the calling thread isn't found when BB has no such thread", async () => {
    expect(await fakeBb().source.threads("thr_nobody", null)).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await fakeBb().source.threads("../etc", ["thr_child0"])).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });

  it("shows a subthread's latest message, the question it waits on, and its reasoning level", async () => {
    const view = await fakeBb().source.threads("thr_mine00", null);
    expect(view.ok && view.threads[0]).toMatchObject({
      id: "thr_child0",
      needsInput: true,
      model: "opus",
      reasoning: "high",
      lastMessage: {
        text: "Built `Orbit.app` on **feat/399**.\n\nWaiting for the install receipt.",
        truncated: false,
      },
      pending: {
        kind: "question",
        action: "Answer a question",
        text: "Install feat/399 or main?",
        options: ["feat/399", "main"],
        more: 0,
        since: 40,
      },
      runningWorkers: 0,
    });
  });

  it("counts an idle parent's running workers, hidden ones included", async () => {
    const view = await fakeBb().source.threads("thr_mine00", ["thr_idle00", "thr_work01"]);
    expect(view.ok && view.threads).toMatchObject([
      {
        id: "thr_idle00",
        status: "idle",
        needsInput: false,
        pending: null,
        lastMessage: null,
        runningWorkers: 2,
      },
      { id: "thr_work01", status: "active", runningWorkers: 0 },
    ]);
  });

  it("batches new worker IDs, recovering only the ones an incomplete or failed list missed", async () => {
    const { source, sdk, calls, threads } = fakeBb();
    const ids = Array.from({ length: 203 }, (_, i) => `thr_running${i}`);
    for (const id of ids) threads[id] = thread(id, "proj_a", "active", "thr_idle00");
    sdk.threads.listRunning = async () => ids.map((id) => ({ id, hostId: null }));
    const list = sdk.threads.list;
    const sizes: number[] = [];
    sdk.threads.list = async (args) => {
      sizes.push(args.limit);
      if (sizes.length === 2) throw new Error("disconnected");
      return (await list(args)).slice(1);
    };
    const view = await source.threads("thr_mine00", ["thr_idle00"]);
    expect(view.ok && view.threads).toMatchObject([{ runningWorkers: 203 }]);
    expect(sizes).toEqual([200, 3]);
    expect(
      calls
        .filter((c) => c.method === "threads.get" && String(c.args).startsWith("thr_running"))
        .map((c) => c.args),
    ).toEqual(["thr_running0", "thr_running200", "thr_running201", "thr_running202"]);
  });

  it("reads a message again only once the thread has acted, and a running thread's parent once", async () => {
    const { source, calls } = fakeBb();
    await source.threads("thr_mine00", ["thr_idle00", "thr_child0"]);
    await source.threads("thr_mine00", ["thr_idle00", "thr_child0"]);
    const count = (method: string, args: string) =>
      calls.filter((call) => call.method === method && call.args === args).length;
    expect(count("threads.output", "thr_idle00")).toBe(1);
    expect(count("threads.output", "thr_child0")).toBe(1);
    expect(count("threads.get", "thr_work01")).toBe(0);
    expect(calls.filter((call) => call.method === "threads.list")).toEqual([
      {
        method: "threads.list",
        args: {
          threadIds: ["thr_child0", "thr_work01", "thr_work02"],
          includeHidden: true,
          limit: 3,
        },
      },
    ]);
    // Interactions are live: read on every poll.
    expect(count("interactions.list", "thr_child0")).toBe(2);
  });

  it("reads a long list a few threads at a time, in order", async () => {
    let open = 0;
    let most = 0;
    const { source, threads, sdk } = fakeBb();
    const ids = Array.from(
      { length: 40 },
      (_, index) => `thr_many${String(index).padStart(2, "0")}`,
    );
    for (const id of ids) threads[id] = thread(id, "proj_a", "idle");
    sdk.threads.output = async () => {
      most = Math.max(most, ++open);
      await new Promise((done) => setTimeout(done, 1));
      open -= 1;
      return { output: null };
    };
    const view = await source.threads("thr_mine00", ids);
    expect(view.ok && view.threads.map((entry) => entry.id)).toEqual(ids);
    expect(most).toBe(8);
  });

  it("shows what it has when BB can't read a thread's message or interactions", async () => {
    const view = await fakeBb().source.threads("thr_mine00", ["thr_broken"]);
    expect(view.ok && view.threads[0]).toMatchObject({
      found: true,
      needsInput: false,
      pending: null,
      lastMessage: null,
    });
  });
});

describe("snapshot size", () => {
  const view: ChangesView = {
    ok: true,
    scope: { kind: "uncommitted", branch: "main", unborn: false },
    files: Array.from({ length: 20 }, (_, index) => ({
      path: `f${index}.ts`,
      previousPath: null,
      kind: "modified" as const,
      additions: 1,
      deletions: 1,
      untracked: false,
      diff: "on-demand" as const,
    })),
    totalFiles: 20,
    filter: null,
    listTruncated: false,
    patches: [],
    livePatches: true,
    takenAt: 0,
    stored: false,
  };

  it("keeps whole patches in file order while they fit, skipping one too large to keep", () => {
    const patches = view.files.map((file, index) => ({
      path: file.path,
      patch: "x".repeat(index === 1 ? 200_000 : 1_000),
      truncated: false,
    }));
    const fitted = fitChanges(view, patches, 6_000);
    expect(fitted.files).toHaveLength(20);
    // f1 is too large to keep at all; f4 would no longer fit.
    expect(fitted.patches.map((patch) => patch.path)).toEqual(["f0.ts", "f2.ts", "f3.ts"]);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(6_000);
    expect(fitted).toMatchObject({ stored: true, livePatches: false, listTruncated: false });
  });

  it("cuts the file list itself, marked truncated, when even the rows don't fit", () => {
    const fitted = fitChanges(view, [], 1_200);
    expect(fitted.files.length).toBeLessThan(20);
    expect(fitted.listTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(1_200);
  });

  it("keys a block's request apart from every other request and block", () => {
    const changes = { kind: "changes", target: { kind: "branch" }, paths: null } as const;
    expect(snapshotKey("thr_a0000", "block", changes)).not.toBe(
      snapshotKey("thr_a0000", "block", { ...changes, target: { kind: "uncommitted" } }),
    );
    expect(snapshotKey("thr_a0000", "block", changes)).not.toBe(
      snapshotKey("thr_a0000", "block2", changes),
    );
    expect(snapshotKey("thr_a0000", "block", changes).startsWith("snapshot:thr_a0000:")).toBe(true);
  });
});
