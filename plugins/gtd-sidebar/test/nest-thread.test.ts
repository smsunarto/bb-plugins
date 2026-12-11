import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { buildInboxTree, nestDropAllowed, unnestDropAllowed } from "../lib/inbox-tree.ts";
import { createThreadNester } from "../lib/nest-thread.ts";

function thread(id: string, overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id,
    projectId: "one",
    title: id,
    titleFallback: null,
    parentNotifications: "auto",
    parentThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    isArchived: false,
    environment: null,
    host: null,
    displayTitle: "",
    lifecycleOwnerThreadId: null,
    sourceThreadId: null,
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    pinnedAt: null,
    pinSortKey: null,
    archivedAt: null,
    href: "",
    isHidden: false,
    createdAt: 100,
    updatedAt: 100,
    lastReadAt: 100,
    latestAttentionAt: 100,
    experimental_statusChangedAt: 100,
    experimental_workEnvironmentIds: [],
    ...overrides,
  };
}

// root -> child -> grandchild, plus a second root and one in another project.
const roots = buildInboxTree(
  [
    thread("root"),
    thread("child", { parentThreadId: "root" }),
    thread("grandchild", { parentThreadId: "child" }),
    thread("other"),
    thread("elsewhere", { projectId: "two" }),
  ],
  () => "active",
);

describe("nestDropAllowed", () => {
  it("lets a root drop onto another root, and a leaf onto a sibling family", () => {
    assert.equal(nestDropAllowed(roots, "other", "root"), true);
    assert.equal(nestDropAllowed(roots, "grandchild", "other"), true);
  });

  it("refuses a row onto itself, its parent, or anything inside its own family", () => {
    assert.equal(nestDropAllowed(roots, "root", "root"), false);
    assert.equal(nestDropAllowed(roots, "child", "root"), false);
    assert.equal(nestDropAllowed(roots, "root", "child"), false);
    assert.equal(nestDropAllowed(roots, "root", "grandchild"), false);
  });

  it("refuses a drop across projects or onto an unknown row", () => {
    assert.equal(nestDropAllowed(roots, "other", "elsewhere"), false);
    assert.equal(nestDropAllowed(roots, "other", "missing"), false);
    assert.equal(nestDropAllowed(roots, "missing", "other"), false);
  });

  it("refuses nesting a root Captain or RPC-listed Captain while allowing Captain-origin crew", () => {
    const withCaptain = buildInboxTree(
      [
        thread("captain", { originPluginId: "captain" }),
        thread("rpc-captain"),
        thread("crew", { parentThreadId: "captain", originPluginId: "captain" }),
        thread("other"),
      ],
      () => "active",
      { captainIds: new Set(["captain", "rpc-captain"]) },
    );
    const captainIds = new Set(["captain", "rpc-captain"]);
    // Root Captain cannot be nested even when captainIds is omitted.
    assert.equal(nestDropAllowed(withCaptain, "captain", "other"), false);
    assert.equal(nestDropAllowed(withCaptain, "captain", "other", captainIds), false);
    // RPC-listed Captain cannot be nested either.
    assert.equal(nestDropAllowed(withCaptain, "rpc-captain", "other", captainIds), false);
    // A Captain-origin crew child can be re-nested, and other rows can nest under a Captain.
    assert.equal(nestDropAllowed(withCaptain, "crew", "other", captainIds), true);
    assert.equal(nestDropAllowed(withCaptain, "other", "captain", captainIds), true);
  });
});

describe("unnestDropAllowed", () => {
  it("lets a nested row drop onto its own project's header, and nothing else", () => {
    assert.equal(unnestDropAllowed(roots, "grandchild", "one"), true);
    assert.equal(unnestDropAllowed(roots, "root", "one"), false);
    assert.equal(unnestDropAllowed(roots, "child", "two"), false);
  });
});

/** bb's threads area reduced to the two calls the nester makes. */
function fakeThreads(
  rows: {
    id: string;
    projectId: string;
    parentThreadId: string | null;
    originPluginId?: string | null;
  }[],
) {
  const updates: { threadId: string; parentThreadId: string | null | undefined }[] = [];
  const threads = {
    updates,
    async get({ threadId }: { threadId: string }) {
      const row = rows.find((candidate) => candidate.id === threadId);
      if (row === undefined) throw new Error(`no thread ${threadId}`);
      return row;
    },
    async update(args: { threadId: string; parentThreadId?: string | null }) {
      updates.push({ threadId: args.threadId, parentThreadId: args.parentThreadId });
      return { ok: true };
    },
  };
  return threads;
}

function nesterOver(rows: Parameters<typeof fakeThreads>[0]) {
  const threads = fakeThreads(rows);
  const nester = createThreadNester(threads as unknown as Parameters<typeof createThreadNester>[0]);
  return { threads, nester };
}

const table = [
  { id: "root", projectId: "one", parentThreadId: null },
  { id: "child", projectId: "one", parentThreadId: "root" },
  { id: "grandchild", projectId: "one", parentThreadId: "child" },
  { id: "other", projectId: "one", parentThreadId: null },
  { id: "elsewhere", projectId: "two", parentThreadId: null },
];

describe("createThreadNester", () => {
  it("writes bb's parentThreadId for a valid nest and null for a lift", async () => {
    const { threads, nester } = nesterOver(table);
    assert.deepEqual(await nester.nest("other", "root"), { ok: true });
    assert.deepEqual(await nester.nest("grandchild", null), { ok: true });
    assert.deepEqual(threads.updates, [
      { threadId: "other", parentThreadId: "root" },
      { threadId: "grandchild", parentThreadId: null },
    ]);
  });

  it("refuses self, the current parent, a cycle, and a cross-project parent without writing", async () => {
    const { threads, nester } = nesterOver(table);
    assert.deepEqual(await nester.nest("root", "root"), { ok: false, reason: "self" });
    assert.deepEqual(await nester.nest("child", "root"), { ok: false, reason: "same-parent" });
    assert.deepEqual(await nester.nest("root", "grandchild"), { ok: false, reason: "cycle" });
    assert.deepEqual(await nester.nest("other", "elsewhere"), {
      ok: false,
      reason: "cross-project",
    });
    assert.deepEqual(await nester.nest("root", null), { ok: false, reason: "same-parent" });
    assert.deepEqual(threads.updates, []);
  });

  it("reports an unknown thread or a failed write", async () => {
    const { threads, nester } = nesterOver(table);
    assert.deepEqual(await nester.nest("missing", "root"), { ok: false, reason: "not-found" });
    assert.deepEqual(await nester.nest("other", "missing"), { ok: false, reason: "not-found" });
    threads.update = async () => {
      throw new Error("host offline");
    };
    assert.deepEqual(await nester.nest("other", "root"), { ok: false, reason: "update-failed" });
  });

  it("refuses nesting a root Captain without writing, while allowing a Captain-origin crew child", async () => {
    const { threads, nester } = nesterOver([
      { id: "captain", projectId: "one", parentThreadId: null, originPluginId: "captain" },
      { id: "crew", projectId: "one", parentThreadId: "captain", originPluginId: "captain" },
      { id: "other", projectId: "one", parentThreadId: null, originPluginId: null },
    ]);
    assert.deepEqual(await nester.nest("captain", "other"), { ok: false, reason: "long-lived" });
    assert.deepEqual(threads.updates, []);
    assert.deepEqual(await nester.nest("crew", "other"), { ok: true });
    assert.deepEqual(threads.updates, [{ threadId: "crew", parentThreadId: "other" }]);
  });
});
