// BBP-250 round 5 review: the reviewer's repros, in real tabs (testing/windows.ts), named after the finding each
// reproduces. A read never settles a newer edit (round 6: no read settles any); an undo refused for its write id alone
// stays where it was, without a read to find out why, and undos run one at a time; a kept rename from the format-4
// saver is submitted as a rename. The server's (5): src/server/round5.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pause,
  resetServer,
  server,
  serverText,
  settle,
  shared,
  storedTexts,
  window,
} from "./testing/windows";

let task: string;
beforeEach(() => {
  vi.useFakeTimers();
  task = resetServer().run({
    kind: "createTask",
    task: {
      title: "Base",
      status: "todo",
      priority: 0,
      tags: [],
      length: 60,
      notes: "base",
      link: "",
    },
  }).taskId!;
});
afterEach(() => void vi.useRealTimers());

describe("round 5, finding 1: a read sent before a reply doesn't settle the edit typed after it", () => {
  it("keeps the same text typed again when a read the server answered before the peer's save arrives after the reply", async () => {
    // The reviewer's repro: A's read is answered by the server, then held on its way back.
    const a = await window("A"),
      b = await window("B");
    a.mode = "holdReply";
    let s = a.type(task, "title", "First");
    await pause();
    await b.sync();
    let releaseRead = () => {};
    const ws = server(),
      changes = ws.changes.bind(ws);
    const client = (a as unknown as { client: () => { changes: typeof changes } }).client();
    client.changes = (async (since: number) => {
      const ch = structuredClone(changes(since));
      await new Promise<void>((res) => (releaseRead = res));
      return ch;
    }) as unknown as typeof changes;
    a.data.connect(client as never);
    await settle();
    b.type(task, "title", "Peer");
    await pause();
    s = a.type(task, "title", "Second", s);
    a.type(task, "title", "First", s);
    await pause();
    await a.release();
    releaseRead();
    await settle();
    expect(serverText(task).title).toBe("Peer");
    expect(storedTexts()).toContain("First");
  });
});

describe("round 5, finding 2: an undo refused for its write id alone stays, without a read", () => {
  it("keeps the step when the read after the refusal fails", async () => {
    // The reviewer's repro.
    const a = await window("A");
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await a.sync();
    const ws = server();
    ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50001));
    a.mode = "holdReply";
    const undo = a.data.undo();
    await settle();
    a.mode = "offline";
    await a.release();
    expect(await undo).toBe(false);
    await a.reconnect();
    expect(await a.data.undo()).toBe(true);
    await pause();
    expect(server().snapshot().tasks[0]!.priority).toBe(0);
  });
});

describe("round 5, finding 3: undos run one at a time", () => {
  it("keeps the undo order when two undos are pressed before a refusal for the write id alone arrives", async () => {
    // The reviewer's repro.
    const a = await window("A");
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await a.data.act({ kind: "setStatus", ids: [task], status: "done" });
    await a.sync();
    const ws = server();
    ws.docs.transaction(() => ws.docs.setCounter("revision", ws.docs.revision() + 50001));
    a.mode = "holdReply";
    const undo1 = a.data.undo();
    const undo2 = a.data.undo();
    await settle();
    a.mode = "online";
    await a.release();
    await a.release();
    // The first is refused for its id and its step goes back where it was. The second chooses its step only once the
    // first is answered (round 12), so it takes that step again, now with a current read, rather than the older one:
    // the undos still walk back the status, then the priority.
    expect(await undo1).toBe(false);
    expect(await undo2).toBe(true);
    await pause();
    expect(ws.snapshot().tasks[0]!).toMatchObject({ status: "todo", priority: 2 });
    expect(await a.data.undo()).toBe(true);
    await pause();
    expect(ws.snapshot().tasks[0]!).toMatchObject({ status: "todo", priority: 0 });
  });
});

describe("round 5, finding 4: keeping a rename the format-4 saver left open submits it as a rename", () => {
  it("is trimmed and undoable", async () => {
    // The reviewer's repro.
    const base = Number(server().snapshot().tasks[0]!._v!.title.slice(1));
    shared.set(
      `scott-workspace.draft:w_old:${task}:title`,
      JSON.stringify({
        base,
        gen: "legacy",
        notes: "  New name  ",
        opened: "Base",
        unsubmitted: true,
        v: 4,
      }),
    );
    const a = await window("A");
    await a.saver.keepMine(task, "title");
    await pause();
    expect(serverText(task).title).toBe("New name");
    expect(await a.data.undo()).toBe(true);
    await pause();
    expect(serverText(task).title).toBe("Base");
  });
});
