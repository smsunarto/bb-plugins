// BBP-250 round 7 review: the reviewer's repros, in real tabs (testing/windows.ts), named after the finding each
// reproduces. A rename's resave is coalesced into its earlier step only over the revision that step's save left; a step
// put back defers only older taken steps; the undo history counts taken steps in its limit; and a step whose write isn't
// answered yet still accepts the versions an undo moves its documents to.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pause, resetServer, server, serverText, settle, window } from "./testing/windows";

const make = (title: string) => ({
  title,
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  notes: "",
  link: "",
});

let task: string;
beforeEach(() => {
  vi.useFakeTimers();
  task = resetServer().run({
    kind: "createTask",
    task: { ...make("Base"), notes: "base" },
  }).taskId!;
});
afterEach(() => void vi.useRealTimers());

/** A rename saved and submitted again while its reply is held, then saved over by B: A's draft asks. */
async function keptOverPeer() {
  const a = await window("A"),
    b = await window("B");
  a.mode = "holdReply";
  const hooks = {
    sent: (p: Parameters<typeof a.data.undoable>[0]) => a.data.undoable(p, "Renamed"),
  };
  a.saver.save(task, "title", "Mine", a.seen(task, "title"), hooks);
  await settle();
  a.saver.save(task, "title", "Mine", a.saver.shownOf(task, "title", "rename"), hooks);
  await b.sync();
  b.saver.save(task, "title", "Peer", b.seen(task, "title"));
  await pause();
  a.mode = "online";
  await a.release();
  await a.sync();
  await pause();
  expect(a.saver.draftOf(task, "title")?.conflict).toBe(true);
  return a;
}

describe("round 7, finding 1: Keep mine over a peer's title is its own Undo step", () => {
  it("registers Undo when Keep mine overwrites the competing title", async () => {
    // The reviewer's repro.
    const a = await keptOverPeer();
    await a.saver.keepMine(task, "title");
    await pause();
    await a.sync();
    expect(serverText(task).title).toBe("Mine");
    expect(await a.data.undo()).toBe(true);
    expect(serverText(task).title).toBe("Peer");
  });

  it("doesn't undo an independent priority change along with Keep mine", async () => {
    // The reviewer's repro.
    const a = await keptOverPeer();
    await a.data.act({ kind: "setPriority", ids: [task], priority: 3 });
    await a.sync();
    await a.saver.keepMine(task, "title");
    await pause();
    await a.sync();
    expect(serverText(task).title).toBe("Mine");
    expect(await a.data.undo()).toBe(true);
    expect(serverText(task).title).toBe("Peer");
    expect(server().snapshot().tasks[0]!.priority).toBe(3);
  });
});

describe("round 7, finding 2: a step put back defers only older taken steps", () => {
  it("honors an Undo pressed for a newer task while an older step waits for its refusal", async () => {
    // The reviewer's repro.
    const a = await window("A");
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await a.sync();
    const ws = server();
    ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50001));
    a.mode = "holdReply";
    const old = a.data.undo();
    await settle();
    a.mode = "online";
    await a.sync();
    const made = await a.data.act({ kind: "createTask", task: make("Newer") });
    // Round 13: pressed while the old undo is out, it does nothing; pressed after, it undoes the newer action.
    expect(await a.data.undo()).toBe(false);
    await a.release();
    expect(await old).toBe(false);
    expect(await a.data.undo()).toBe(true);
    expect(ws.snapshot().tasks.find((t) => t._id === made!.taskId)).toBeUndefined();
    // The refused step is still there for the next press.
    expect(await a.data.undo()).toBe(true);
    expect(ws.snapshot().tasks[0]!.priority).toBe(0);
  });
});

describe("round 7, finding 3: the undo history keeps 80 steps, taken ones counted", () => {
  const step = (a: Awaited<ReturnType<typeof window>>, n: number) => {
    for (let i = 0; i < n; i++) a.data.undoable(Promise.resolve({ undo: [] }), "action");
  };

  it("a step returned after 80 newer actions doesn't make an 81st", async () => {
    // The reviewer's repro.
    const ws = server();
    const a = await window("A");
    step(a, 80);
    ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50001));
    a.mode = "holdReply";
    const first = a.data.undo();
    await settle();
    step(a, 80);
    a.mode = "online";
    await a.release();
    expect(await first).toBe(false);
    await a.sync();
    for (let i = 0; i < 80; i++) expect(await a.data.undo()).toBe(true);
    expect(await a.data.undo()).toBe(false);
  });

  it("the whole history taken before 80 newer actions doesn't come back as 160", async () => {
    const ws = server();
    const a = await window("A");
    step(a, 80);
    ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50001));
    a.mode = "holdReply";
    const presses = Array.from({ length: 80 }, () => a.data.undo());
    await settle();
    step(a, 80);
    a.mode = "online";
    await a.release();
    for (const p of presses) expect(await p).toBe(false);
    await a.sync();
    for (let i = 0; i < 80; i++) expect(await a.data.undo()).toBe(true);
    expect(await a.data.undo()).toBe(false);
  });
});

describe("round 7, also: a taken step whose write isn't answered yet accepts what an undo moved", () => {
  it("rebases a reserved earlier undo even if that action's reply hasn't arrived", async () => {
    // The reviewer's repro (found on ed50c0ffd too).
    const a = await window("A");
    a.mode = "holdReply";
    const first = a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await settle();
    a.mode = "online";
    await a.data.act({ kind: "setStatus", ids: [task], status: "done" });
    await a.sync();
    // Round 13: presses while the first action is out do nothing; after its answer, two presses walk back both.
    expect(await a.data.undo()).toBe(false);
    expect(server().snapshot().tasks[0]!.status).toBe("done");
    await a.release();
    await first;
    expect(await a.data.undo()).toBe(true);
    expect(await a.data.undo()).toBe(true);
    expect(server().snapshot().tasks[0]!.priority).toBe(0);
  });
});
