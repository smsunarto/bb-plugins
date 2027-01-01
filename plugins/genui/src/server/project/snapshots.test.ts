import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { createSnapshots } from "../../../test/server";
import type { CommitsView } from "../../core/components/project/project";

const commits = (head: string): CommitsView => ({
  ok: true,
  branch: "work",
  checkout: "branch",
  head,
  base: "main",
  onBase: false,
  ahead: 1,
  behind: 0,
  commits: [],
  commitsTruncated: false,
  takenAt: 1_000,
  stored: true,
});

/** One plugin's storage, which every copy of the plugin that runs shares. */
function storage() {
  const { bb, harness } = createFakePluginHost({ pluginId: "genui" });
  onTestFinished(() => harness.lifecycle.dispose());
  return bb.storage;
}

/** A read that says when it began and answers when told to. */
function heldRead(head: string) {
  let begin!: () => void;
  let answer!: () => void;
  const begun = new Promise<void>((resolve) => (begin = resolve));
  const answered = new Promise<void>((resolve) => (answer = resolve));
  return {
    begun,
    answer,
    live: async () => {
      begin();
      await answered;
      return commits(head);
    },
  };
}

const unread = async (): Promise<CommitsView> => {
  throw new Error("read again");
};

// While the plugin reloads, two copies of it run on the same storage.
it("keeps the read that began last when both answer at once", async () => {
  const kept = storage();
  const before = heldRead("before");
  const after = heldRead("after");
  const old = createSnapshots(kept).commits("key", "thread", false, before.live);
  await before.begun;
  const reloaded = createSnapshots(kept);
  const refresh = reloaded.commits("key", "thread", true, after.live);
  await after.begun;
  after.answer();
  before.answer();
  // Its own caller still sees what the older read found, marked as not kept.
  expect(await old).toMatchObject({ head: "before", stored: false });
  expect(await refresh).toMatchObject({ head: "after", stored: true });
  expect(await reloaded.commits("key", "thread", false, unread)).toMatchObject({ head: "after" });
});

it("tells reads that began in the same millisecond apart", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  onTestFinished(() => now.mockRestore());
  const kept = storage();
  const before = heldRead("before");
  const old = createSnapshots(kept).commits("key", "thread", false, before.live);
  await before.begun;
  const reloaded = createSnapshots(kept);
  await reloaded.commits("key", "thread", true, async () => commits("after"));
  before.answer();
  expect(await old).toMatchObject({ stored: false });
  expect(await reloaded.commits("key", "thread", false, unread)).toMatchObject({ head: "after" });
});

it("replaces what an older read kept while this one was under way", async () => {
  const kept = storage();
  const before = heldRead("before");
  const after = heldRead("after");
  const old = createSnapshots(kept).commits("key", "thread", false, before.live);
  await before.begun;
  const reloaded = createSnapshots(kept);
  const refresh = reloaded.commits("key", "thread", true, after.live);
  await after.begun;
  before.answer();
  expect(await old).toMatchObject({ head: "before", stored: true });
  after.answer();
  expect(await refresh).toMatchObject({ head: "after", stored: true });
  expect(await reloaded.commits("key", "thread", false, unread)).toMatchObject({ head: "after" });
});

it("shows a view an earlier version kept until a refresh replaces it", async () => {
  const kept = storage();
  const row = { v: 1, kind: "commits", threadId: "thread" };
  await kept.kv.set("key", { ...row, view: commits("kept") });
  await kept.kv.set("damaged", { ...row, view: { ok: true } });
  const snapshots = createSnapshots(kept);
  const live = async () => commits("live");
  expect(await snapshots.commits("key", "thread", false, unread)).toMatchObject({ head: "kept" });
  expect(await snapshots.commits("key", "thread", true, live)).toMatchObject({ head: "live" });
  expect(await snapshots.commits("key", "thread", false, unread)).toMatchObject({ head: "live" });
  // One it can't read is read again.
  expect(await snapshots.commits("damaged", "thread", false, live)).toMatchObject({ head: "live" });
});

it("answers a failed read without keeping it", async () => {
  const kept = storage();
  const snapshots = createSnapshots(kept);
  const answer = snapshots.commits("key", "thread", false, async () => ({
    ok: false,
    reason: "unavailable",
    message: "laptop is offline",
  }));
  await expect(answer).rejects.toMatchObject({ message: "laptop is offline" });
  expect(
    await snapshots.commits("key", "thread", false, async () => commits("back")),
  ).toMatchObject({ head: "back", stored: true });
});

it("still answers when the database can't keep the view", async () => {
  const kept = storage();
  const broken = {
    ...kept,
    database: () => {
      throw new Error("disk I/O error");
    },
  };
  expect(
    await createSnapshots(broken).commits("key", "thread", false, async () => commits("live")),
  ).toMatchObject({ head: "live", stored: false });
});
