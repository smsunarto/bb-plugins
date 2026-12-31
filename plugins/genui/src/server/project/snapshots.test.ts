import { expect, it } from "vite-plus/test";
import { createSnapshots } from "../../../test/server";
import type { ChangesView, CommitsView } from "../../core/components/project/project";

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

function storage() {
  const rows = new Map<string, unknown>();
  return {
    rows,
    get: async (key: string) => rows.get(key),
    set: async (key: string, value: unknown) => void rows.set(key, structuredClone(value)),
  };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

it("keeps the newer read when a reload has two copies of the plugin running", async () => {
  const kept = storage();
  const old = createSnapshots(kept);
  const begun = gate();
  const slow = gate();
  // The old copy starts reading, the plugin reloads, and the new copy's refresh finishes first.
  const late = old.commits("key", "thread", false, async () => {
    begun.open();
    await slow.opened;
    return commits("before");
  });
  await begun.opened;
  await tick();
  const fresh = createSnapshots(kept);
  expect(await fresh.commits("key", "thread", true, async () => commits("after"))).toMatchObject({
    head: "after",
    stored: true,
  });
  slow.open();
  // Its own caller still sees what it read, marked as not kept.
  expect(await late).toMatchObject({ head: "before", stored: false });
  expect(await fresh.commits("key", "thread", false, async () => commits("again"))).toMatchObject({
    head: "after",
  });
});

it("replaces an older copy's row that was written while this one read", async () => {
  const kept = storage();
  const old = createSnapshots(kept);
  const begun = gate();
  const oldRead = gate();
  const early = old.commits("key", "thread", false, async () => {
    begun.open();
    await oldRead.opened;
    return commits("before");
  });
  await begun.opened;
  await tick();
  const newRead = gate();
  const refresh = createSnapshots(kept).commits("key", "thread", true, async () => {
    await newRead.opened;
    return commits("after");
  });
  oldRead.open();
  expect(await early).toMatchObject({ head: "before", stored: true });
  newRead.open();
  expect(await refresh).toMatchObject({ head: "after", stored: true });
  expect(kept.rows.get("key")).toMatchObject({ view: { head: "after" } });
});

it("shows a row an earlier version kept, and reads again past one it can't read", async () => {
  const kept = storage();
  kept.rows.set("key", { v: 1, kind: "commits", threadId: "thread", view: commits("kept") });
  const snapshots = createSnapshots(kept);
  const live = async () => commits("live");
  expect(await snapshots.commits("key", "thread", false, live)).toMatchObject({ head: "kept" });
  // Another thread's row, or one of another shape, is not this block's.
  expect(await snapshots.commits("key", "other", false, live)).toMatchObject({ head: "live" });
  kept.rows.set("key", { v: 1, kind: "commits", threadId: "thread", view: { ok: true } });
  expect(await snapshots.commits("key", "thread", false, live)).toMatchObject({ head: "live" });
});

it("answers a failed read without keeping it", async () => {
  const kept = storage();
  const failed = async (): Promise<ChangesView> => {
    throw new Error("unused");
  };
  const answer = createSnapshots(kept).changes("key", "thread", false, async () => ({
    ok: false,
    reason: "unavailable",
    message: "laptop is offline",
  }));
  await expect(answer).rejects.toMatchObject({ message: "laptop is offline" });
  expect(kept.rows.size).toBe(0);
  await expect(createSnapshots(kept).changes("key", "thread", false, failed)).rejects.toThrow();
});
