import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { SettleOwner } from "../lib/settle-owner.ts";
import { deferred, makeSidebarThread as thread } from "./helpers.ts";

interface Call {
  call: string;
  resolve: (value?: unknown) => void;
  reject: () => void;
}

/** bb behind the owner, every answer given by hand. */
function fakeBb(options: { confirms?: boolean | null; plain?: boolean } = {}) {
  const calls: Call[] = [];
  const pending = (call: string) =>
    new Promise<unknown>((resolve, reject) => {
      calls.push({ call, resolve, reject: () => reject(new Error("refused")) });
    });
  const events: string[] = [];
  const native: string[] = [];
  type ArchiveState = boolean | null | ((id: string) => boolean | null | Promise<boolean>);
  let archivedNow: ArchiveState = false;
  const owner = new SettleOwner(
    {
      archiveConfirms: async () => (options.confirms === undefined ? false : options.confirms),
      isPlain: async () => options.plain ?? true,
      archive: async (id) => ((await pending(`archive ${id}`)) as string[] | undefined) ?? [id],
      unarchive: async (id) => {
        await pending(`unarchive ${id}`);
      },
      archivedWith: async () => [],
      isArchived: async (id) => (typeof archivedNow === "function" ? archivedNow(id) : archivedNow),
    },
    {
      archived: (id, ids) => events.push(`archived ${id} [${ids.join(",")}]`),
      failed: (title) => events.push(`failed archive ${title}`),
      notRestored: (title, stayed) =>
        events.push(`not restored ${title} thread=${stayed.thread} others=${stayed.others}`),
      notStarted: (title) => events.push(`not started ${title}`),
    },
    () => 7,
  );
  const listed = new Map<string, PluginSidebarThread>();
  const view = {
    listed: (id: string) => listed.get(id),
    native: (t: PluginSidebarThread) => native.push(t.id),
  };
  const detach = owner.attach(view);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const next = async (answer: (call: Call) => void) => {
    await flush();
    const call = calls.shift();
    assert.ok(call, "a request is waiting");
    answer(call);
    await flush();
    return call.call;
  };
  return {
    owner,
    events,
    native,
    listed,
    detach,
    flush,
    calls,
    setArchivedNow: (value: ArchiveState) => {
      archivedNow = value;
    },
    answer: (value?: unknown) => next((call) => call.resolve(value)),
    refuse: () => next((call) => call.reject()),
  };
}

describe("SettleOwner", () => {
  it("uses native Settle so only the Cloud provider announces its Undo", async () => {
    const bb = fakeBb();
    const job = { ...thread("job"), providerId: "devin-cloud" };
    bb.listed.set(job.id, job);
    bb.owner.settle(job, true);
    await bb.flush();
    assert.deepEqual(bb.native, ["job"]);
    assert.deepEqual(bb.calls, []);
    assert.deepEqual(bb.events, []);
  });
  it("draws nothing and sends nothing until the setting and bb's data are read", async () => {
    const bb = fakeBb();
    const a = thread("a");
    bb.listed.set("a", a);
    bb.owner.settle(a, true);
    assert.equal(bb.owner.snapshot().get("a")?.phase, "checking");
    assert.equal(bb.calls.length, 0);
    await bb.flush();
    assert.equal(bb.owner.snapshot().get("a")?.phase, "sending");
    assert.equal(bb.owner.snapshot().get("a")?.baseline, a);
  });

  it("refuses Settle and Un-settle while a request is under way", async () => {
    const bb = fakeBb();
    const a = thread("a");
    bb.owner.settle(a, true);
    await bb.flush();
    assert.equal(bb.owner.isBusy("a"), true);
    bb.owner.unsettle(a);
    bb.owner.settle(a, true);
    assert.equal(await bb.answer(), "archive a");
    assert.equal(bb.calls.length, 0);
    assert.equal(bb.owner.isBusy("a"), false);
  });

  it("runs bb's Archive when confirmation is on, unreadable, or bb's data shows a family", async () => {
    for (const options of [{ confirms: true }, { confirms: null }, { plain: false }]) {
      const bb = fakeBb(options);
      bb.owner.settle(thread("a"), true);
      await bb.flush();
      assert.deepEqual(bb.native, ["a"], JSON.stringify(options));
      assert.equal(bb.calls.length, 0);
      assert.equal(bb.owner.snapshot().size, 0);
    }
  });

  it("runs bb's Archive through any list still mounted, and says so when none is", async () => {
    const bb = fakeBb({ confirms: true });
    bb.owner.settle(thread("a"), true);
    bb.detach();
    await bb.flush();
    assert.deepEqual(bb.native, []);
    assert.deepEqual(bb.events, ["not started a"]);
  });

  it("sends a direct archive after the list unmounts", async () => {
    const bb = fakeBb();
    bb.owner.settle(thread("a"), true);
    bb.detach();
    assert.equal(await bb.answer(), "archive a");
    assert.deepEqual(bb.events, ["archived a [a]"]);
  });

  it("offers Undo for exactly what bb archived, and restores all of it", async () => {
    const bb = fakeBb();
    bb.owner.settle(thread("a"), true);
    await bb.answer(["helper", "a"]);
    assert.deepEqual(bb.events, ["archived a [helper,a]"]);
    bb.owner.undo("a", ["helper", "a"], "a");
    assert.equal(await bb.answer(), "unarchive a");
    assert.equal(await bb.answer(), "unarchive helper");
  });

  it("tries every thread an Undo restores, and names what stayed archived", async () => {
    const bb = fakeBb();
    bb.owner.settle(thread("a"), true);
    await bb.answer(["second", "first", "a"]);
    bb.owner.undo("a", ["second", "first", "a"], "a");
    assert.equal(await bb.answer(), "unarchive a");
    bb.setArchivedNow((id) => id === "first");
    assert.equal(await bb.refuse(), "unarchive first");
    // The failure does not stop the rest.
    assert.equal(await bb.answer(), "unarchive second");
    assert.deepEqual(bb.events.slice(1), ["not restored a thread=false others=1"]);
    assert.equal(bb.owner.snapshot().get("a")?.draw, "active");
  });

  it("keeps the thread settled when its own restore fails and bb still has it archived", async () => {
    const bb = fakeBb();
    bb.owner.settle(thread("a"), true);
    await bb.answer(["helper", "a"]);
    bb.owner.undo("a", ["helper", "a"], "a");
    bb.setArchivedNow(true);
    assert.equal(await bb.refuse(), "unarchive a");
    assert.equal(await bb.refuse(), "unarchive helper");
    assert.deepEqual(bb.events.slice(1), ["not restored a thread=true others=1"]);
    assert.equal(bb.owner.snapshot().get("a")?.draw, "archived");
  });

  it("offers no Undo when another client archived the thread first", async () => {
    const bb = fakeBb();
    bb.owner.settle(thread("a"), true);
    await bb.answer([]);
    assert.deepEqual(bb.events, []);
  });

  it("draws what bb reports after a lost answer", async () => {
    const bb = fakeBb();
    bb.owner.settle(thread("a"), true);
    // The archive reached bb, but its answer did not reach the window.
    bb.setArchivedNow(true);
    await bb.refuse();
    assert.equal(bb.owner.snapshot().get("a")?.draw, "archived");
    assert.deepEqual(bb.events, []);
  });

  it("puts the row back with a message when bb never archived it", async () => {
    const bb = fakeBb();
    bb.owner.settle(thread("a"), true);
    bb.setArchivedNow(false);
    await bb.refuse();
    assert.equal(bb.owner.snapshot().get("a")?.draw, "active");
    assert.deepEqual(bb.events, ["failed archive a"]);
  });

  it("drops the draw with a message when bb's state cannot be read either", async () => {
    const bb = fakeBb();
    bb.owner.settle(thread("a"), true);
    bb.setArchivedNow(null);
    await bb.refuse();
    assert.equal(bb.owner.snapshot().has("a"), false);
    assert.deepEqual(bb.events, ["failed archive a"]);
  });

  it("asks bb when its list sends a newer entry that disagrees with bb's answer", async () => {
    const bb = fakeBb();
    const a = thread("a");
    bb.listed.set("a", a);
    bb.owner.settle(a, true);
    await bb.answer();
    // A rename that landed before the archive: still active in the list.
    bb.listed.set("a", { ...a, displayTitle: "Renamed" });
    bb.setArchivedNow(true);
    bb.owner.prune((id) => bb.listed.get(id));
    await bb.flush();
    assert.equal(bb.owner.snapshot().get("a")?.draw, "archived");
    // Another client restored it: bb says active, and the row draws the list.
    bb.listed.set("a", { ...a, displayTitle: "Restored" });
    bb.setArchivedNow(false);
    bb.owner.prune((id) => bb.listed.get(id));
    await bb.flush();
    assert.equal(bb.owner.snapshot().has("a"), false);
  });

  it("keeps Undo's check when the earlier archive read returns first", async () => {
    const bb = fakeBb();
    const a = thread("a");
    const previous = deferred<boolean>();
    const restored = deferred<boolean>();
    const listed = () => bb.listed.get("a");
    bb.listed.set("a", a);
    bb.owner.settle(a, true);
    await bb.answer();
    bb.setArchivedNow(() => previous.promise);
    bb.listed.set("a", { ...a, displayTitle: "Renamed" });
    bb.owner.prune(listed);
    bb.owner.undo("a", ["a"], a.displayTitle);
    await bb.answer();
    bb.setArchivedNow(() => restored.promise);
    bb.listed.set("a", { ...a, isArchived: true });
    bb.owner.prune(listed);
    previous.resolve(true);
    await bb.flush();
    assert.equal(bb.owner.snapshot().get("a")?.rechecking, true);
    restored.resolve(false);
    await bb.flush();
    assert.equal(bb.owner.snapshot().get("a")?.draw, "active");
    assert.equal(bb.owner.snapshot().get("a")?.rechecking, false);
  });

  it("ends a settle once bb's list sends a newer entry for the thread", async () => {
    const bb = fakeBb();
    const a = thread("a");
    bb.listed.set("a", a);
    bb.owner.settle(a, true);
    await bb.answer();
    bb.owner.prune((id) => bb.listed.get(id));
    assert.equal(bb.owner.snapshot().has("a"), true);
    bb.listed.set("a", { ...a, isArchived: true });
    bb.owner.prune((id) => bb.listed.get(id));
    assert.equal(bb.owner.snapshot().has("a"), false);
  });
});
