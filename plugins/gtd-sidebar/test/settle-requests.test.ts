import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SettleRequests } from "../lib/settle-requests.ts";

/** bb's archive and unarchive, answered by hand in any order. */
function fakeBb() {
  const calls: string[] = [];
  const waiting: {
    call: string;
    resolve: (ids?: readonly string[]) => void;
    reject: () => void;
  }[] = [];
  const events = { archived: [] as string[], failed: [] as string[] };
  const requests = new SettleRequests(
    {
      archive: (threadId) =>
        new Promise((resolve, reject) => {
          calls.push(`archive ${threadId}`);
          waiting.push({
            call: `archive ${threadId}`,
            resolve: (ids) => resolve(ids ?? [threadId]),
            reject: () => reject(new Error("refused")),
          });
        }),
      unarchive: (threadId) =>
        new Promise((resolve, reject) => {
          calls.push(`unarchive ${threadId}`);
          waiting.push({
            call: `unarchive ${threadId}`,
            resolve: () => resolve(),
            reject: () => reject(new Error("refused")),
          });
        }),
    },
    {
      archived: (threadId) => events.archived.push(threadId),
      failed: (threadId, request) => events.failed.push(`${request} ${threadId}`),
      changed: () => {},
    },
  );
  const settle = async (answer: (entry: (typeof waiting)[number]) => void) => {
    const entry = waiting.shift();
    assert.ok(entry, "a request is waiting");
    answer(entry);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return entry.call;
  };
  return {
    requests,
    calls,
    events,
    answer: (ids?: readonly string[]) => settle((entry) => entry.resolve(ids)),
    refuse: () => settle((entry) => entry.reject()),
  };
}

describe("SettleRequests", () => {
  it("ends Un-settle then Settle on the last click, from bb's answers", async () => {
    const bb = fakeBb();
    bb.requests.settle("a", 1);
    // The archive answers before the list catches up; the user un-settles…
    assert.equal(await bb.answer(), "archive a");
    bb.requests.unsettle("a");
    // …and settles again while the unarchive is on its way.
    bb.requests.settle("a", 2);
    assert.equal(await bb.answer(), "unarchive a");
    assert.equal(await bb.answer(), "archive a");
    assert.deepEqual(bb.calls, ["archive a", "unarchive a", "archive a"]);
    assert.equal(bb.requests.current.get("a")?.reported, "archived");
    assert.equal(bb.requests.current.get("a")?.intent, "archived");
  });

  it("sends no unarchive when Un-settle and Settle both land before the archive answers", async () => {
    const bb = fakeBb();
    bb.requests.settle("a", 1);
    bb.requests.unsettle("a");
    bb.requests.settle("a", 2);
    await bb.answer();
    assert.deepEqual(bb.calls, ["archive a"]);
    assert.deepEqual(bb.events.archived, ["a"]);
  });

  it("restores after an archive answered for an early Un-settle", async () => {
    const bb = fakeBb();
    bb.requests.settle("a", 1);
    bb.requests.unsettle("a");
    await bb.answer();
    assert.deepEqual(bb.calls, ["archive a", "unarchive a"]);
    // No Undo for an archive the user already took back.
    assert.deepEqual(bb.events.archived, []);
  });

  it("offers Undo only for an archive this window made", async () => {
    const bb = fakeBb();
    bb.requests.settle("a", 1);
    // Another client archived it first: bb reports nothing archived.
    await bb.answer([]);
    assert.deepEqual(bb.events.archived, []);
    assert.equal(bb.requests.current.get("a")?.reported, "archived");
  });

  it("drops a refused archive with a message, and a refused one the user no longer wants silently", async () => {
    const bb = fakeBb();
    bb.requests.settle("a", 1);
    await bb.refuse();
    assert.deepEqual(bb.events.failed, ["archive a"]);
    assert.equal(bb.requests.has("a"), false);
    bb.requests.settle("b", 1);
    bb.requests.unsettle("b");
    await bb.refuse();
    assert.deepEqual(bb.events.failed, ["archive a"]);
    assert.equal(bb.requests.current.get("b")?.reported, "active");
  });

  it("undoes an archive whose settle has already ended", async () => {
    const bb = fakeBb();
    bb.requests.settle("a", 1);
    await bb.answer();
    bb.requests.prune(() => true);
    assert.equal(bb.requests.has("a"), false);
    bb.requests.undo("a", 2);
    assert.equal(await bb.answer(), "unarchive a");
  });
});
