// BBP-250 round 3 review: the reviewer's repros, in real tabs (testing/windows.ts), named after the finding each
// reproduces. A reply's revisions apply only to the fields it wrote; a reply settles a draft only when it answers the
// draft's current edit; an inline rename keeps what it opened on and its submit rules through a reload or another tab's
// Keep mine. The server's (5, 6, 7): src/server/round3.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pause, resetServer, serverText, storedTexts, window } from "./testing/windows";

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

describe("round 3, finding 1: a reply's revisions name only the fields it wrote", () => {
  it("a title's reply doesn't pair the notes this page shows with the revision of notes it hasn't read", async () => {
    const a = await window("A"),
      b = await window("B");
    b.type(task, "notes", "peer notes");
    await pause();
    expect(serverText(task).notes).toBe("peer notes");
    a.mode = "holdReply";
    a.type(task, "title", "A title");
    await pause();
    a.mode = "offline";
    await a.release();
    const shown = a.seen(task, "notes");
    expect(shown.text).toBe("base");
    a.type(task, "notes", "typed over base", shown);
    await pause();
    await a.reconnect();
    await pause();
    expect(serverText(task).notes).toBe("peer notes");
    expect(a.saver.draftOf(task, "notes")).toMatchObject({
      notes: "typed over base",
      conflict: true,
    });
  });
});

describe("round 3, finding 2: a reply settles only the edit it answers", () => {
  it("an earlier save's late reply doesn't settle the same text typed again after a peer's save", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "holdReply";
    let shown = a.type(task, "title", "First");
    await pause();
    shown = a.type(task, "title", "Second", shown);
    await pause();
    await b.sync();
    b.type(task, "title", "Peer");
    await pause();
    expect(serverText(task).title).toBe("Peer");
    shown = a.type(task, "title", "First", shown);
    await pause();
    await a.sync();
    a.mode = "online";
    await a.release();
    await pause();
    await a.sync();
    expect(serverText(task).title === "First" || storedTexts().includes("First")).toBe(true);
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "First", conflict: true });
  });
});

describe("round 3, finding 3: a reload mid-rename keeps the unsaved title the rename opened on", () => {
  it("a failed rename reopened inline, changed and changed back, survives the reload and is sent", async () => {
    const a = await window("A");
    a.mode = "offline";
    a.saver.save(task, "title", "Mine", a.seen(task, "title"));
    await pause();
    let seen = a.saver.shownOf(task, "title", "rename");
    seen = a.saver.edit(task, "title", "Minex", seen, { editing: true })!;
    a.saver.edit(task, "title", "Mine", seen, { editing: true });
    a.close();
    const b = await window("B");
    await b.sync();
    await pause();
    expect(serverText(task).title === "Mine" || storedTexts().includes("Mine")).toBe(true);
    expect(serverText(task).title).toBe("Mine");
  });
});

describe("round 3, finding 3, offline", () => {
  it("a page that reloads offline keeps the failed rename, with Retry, and Retry saves it", async () => {
    const a = await window("A");
    a.mode = "offline";
    a.saver.save(task, "title", "Mine", a.seen(task, "title"));
    await pause();
    let seen = a.saver.shownOf(task, "title", "rename");
    seen = a.saver.edit(task, "title", "Minex", seen, { editing: true })!;
    a.saver.edit(task, "title", "Mine", seen, { editing: true });
    a.close();
    const b = await window("B", true, "offline");
    await pause();
    expect(storedTexts()).toContain("Mine");
    expect(b.saver.draftOf(task, "title")).toMatchObject({ notes: "Mine" });
    expect(b.saver.draftOf(task, "title")?.unsubmitted).toBeUndefined();
    b.mode = "online";
    await b.sync();
    await pause();
    expect(serverText(task).title).toBe("Mine");
  });
});

describe("round 3, finding 4: Keep mine on another tab's inline rename keeps its submit rules", () => {
  it("a blank rename copied from a tab that may be open is never saved", async () => {
    const a = await window("A", false);
    a.saver.edit(task, "title", "   ", a.seen(task, "title"), { editing: true });
    const b = await window("B", false);
    expect(b.saver.draftOf(task, "title")?.conflict).toBe(true);
    await b.saver.keepMine(task, "title");
    await pause();
    expect(serverText(task).title).toBe("Base");
    expect(b.saver.draftOf(task, "title")).toMatchObject({ invalid: true });
  });

  it("a rename with spaces around it is saved trimmed, with Undo", async () => {
    const a = await window("A", false);
    a.saver.edit(task, "title", "  Kept  ", a.seen(task, "title"), { editing: true });
    const b = await window("B", false);
    await b.saver.keepMine(task, "title");
    await pause();
    expect(serverText(task).title).toBe("Kept");
    expect(await b.data.undo()).toBe(true);
    await pause();
    expect(serverText(task).title).toBe("Base");
  });
});

describe("round 3, finding 8: a reply with no text revisions doesn't redraw the workspace", () => {
  it("leaves the page's model as it was until the read after it", async () => {
    const a = await window("A");
    a.mode = "holdReply";
    void a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await pause();
    const shown = a.data.getModel();
    a.mode = "offline"; // the reply arrives; the read it starts can't
    await a.release();
    expect(a.data.getModel()).toBe(shown);
  });
});
