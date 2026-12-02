// BBP-250: the two-tab and failure-path cases from BBP-234's final review where typed text, or its recovery copy, could
// be lost. Each runs real tabs (testing/windows.ts: each tab's own data.ts and saver.ts against one server), named
// after the finding it reproduces.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t as tr } from "../../shared/i18n";
import {
  pause,
  quota,
  resetServer,
  server,
  serverHas,
  serverText,
  settle,
  storedTexts,
  window,
} from "./testing/windows";

const GONE = tr("tasks.save.gone");
const newTask = {
  title: "Base",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  notes: "base",
  link: "",
};

let task: string;
beforeEach(() => {
  vi.useFakeTimers();
  task = resetServer().run({ kind: "createTask", task: newTask }).taskId!;
});
afterEach(() => void vi.useRealTimers());

describe("BBP-250 finding 1: undoing a create in A while B types", () => {
  it("keeps B's text and offers it when the task goes", async () => {
    const a = await window("A"),
      b = await window("B");
    const made = await a.data.act({ kind: "createTask", task: { ...newTask, title: "Made in A" } });
    const id = made!.taskId!;
    await b.sync();
    b.mode = "holdRequest"; // B's save is on its way, not yet in SQLite
    b.saver.edit(id, "notes", "typed in B", b.shows(id, "notes"));
    await pause();
    await a.data.undo();
    expect(serverHas(id)).toBe(false);
    b.mode = "online";
    await b.release();
    await b.sync();
    expect(storedTexts()).toContain("typed in B");
    expect(b.said()).toContain(GONE);
    b.close();
    await window("B again");
    expect(storedTexts()).toContain("typed in B");
  });
});

describe("BBP-250 finding 2: Retry while a refused rename undo is pending", () => {
  it("sends the failed title instead of taking the optimistic undo for its save", async () => {
    const a = await window("A"),
      b = await window("B");
    a.saver.save(task, "title", "Renamed", "Base", { sent: (p) => a.data.undoable(p, "Renamed") });
    await pause();
    await b.sync();
    b.saver.edit(task, "title", "Remote", b.shows(task, "title"));
    await pause();
    await a.sync();
    expect(a.view(task)?.title).toBe("Remote");
    a.mode = "offline";
    a.saver.edit(task, "title", "Base", "Remote"); // the title from before the rename, typed back
    await pause();
    expect(a.saver.draftOf(task, "title")?.failed).toBeTruthy();
    a.mode = "holdReply"; // the undo's refusal waits
    const undone = a.data.undo();
    await settle();
    expect(a.view(task)?.title).toBe("Base"); // the undo shows optimistically: the same text as the draft
    a.mode = "online";
    a.saver.retryField(task, "title");
    await settle();
    await a.release();
    await undone;
    await pause();
    await a.sync();
    expect(serverText(task).title === "Base" || storedTexts().includes("Base")).toBe(true);
  });
});

describe("BBP-250 finding 3: closing before a save's reply", () => {
  it("can't overwrite a revert made elsewhere when the tab reopens", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "holdReply";
    a.saver.edit(task, "title", "First", "Base");
    await pause(); // First is in SQLite; its reply waits
    expect(serverText(task).title).toBe("First");
    a.saver.edit(task, "title", "Second", "First");
    await b.sync();
    b.saver.edit(task, "title", "Base", b.shows(task, "title")); // B reverts First
    await pause();
    expect(serverText(task).title).toBe("Base");
    a.close();
    const again = await window("A again");
    await pause();
    await again.sync();
    await pause();
    expect(serverText(task).title).toBe("Base");
    expect(again.saver.draftOf(task, "title")).toMatchObject({ notes: "Second", conflict: true });
  });
});

describe("BBP-250 finding 4: an earlier save's reply and a separate rename", () => {
  it("doesn't let the reply authorize a rename typed over text it never showed", async () => {
    const a = await window("A"),
      b = await window("B");
    void b;
    a.mode = "offline";
    a.saver.edit(task, "title", "First", "Base"); // the task page's save fails
    await pause();
    a.mode = "online";
    const shown = a.view(task)!.title; // the row's Rename editor opens on Base
    expect(shown).toBe("Base");
    a.mode = "holdReply";
    a.saver.retryField(task, "title"); // First lands; its reply waits
    await settle();
    expect(serverText(task).title).toBe("First");
    a.mode = "online";
    const ask = vi.fn();
    a.saver.save(task, "title", "Renamed", shown, { conflict: ask });
    await settle();
    await a.release();
    await pause();
    await a.sync();
    expect(serverText(task).title).toBe("First");
    expect(ask).toHaveBeenCalled();
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "Renamed", conflict: true });
  });
});

describe("BBP-250 finding 5: an old deletion of this tab's", () => {
  it("doesn't pass for a later deletion in another tab", async () => {
    const a = await window("A"),
      b = await window("B");
    await a.data.act({ kind: "deleteTask", id: task });
    await a.sync();
    await a.data.undo();
    await a.sync();
    expect(serverHas(task)).toBe(true);
    a.mode = "offline";
    a.saver.edit(task, "notes", "noted in A", a.shows(task, "notes"));
    await pause();
    expect(a.saver.draftOf(task, "notes")?.failed).toBeTruthy();
    await b.sync();
    await b.data.act({ kind: "deleteTask", id: task });
    expect(serverHas(task)).toBe(false);
    await a.reconnect();
    await pause();
    expect(storedTexts()).toContain("noted in A");
    expect(a.said()).toContain(GONE);
  });
});

describe("BBP-250 finding 6: a deletion elsewhere while a conflict waits", () => {
  it("still offers the conflicting text", async () => {
    const a = await window("A"),
      b = await window("B");
    b.saver.edit(task, "notes", "from B", "base");
    await pause();
    a.saver.edit(task, "notes", "from A", "base"); // A's editor still showed "base"
    await pause();
    expect(a.saver.draftOf(task, "notes")?.conflict).toBe(true);
    await b.sync();
    await b.data.act({ kind: "deleteTask", id: task });
    await a.sync();
    await pause();
    expect(a.said()).toContain(GONE);
    expect(storedTexts()).toContain("from A");
  });
});

describe("BBP-250 finding 7: without Web Locks", () => {
  it("a new tab asks about a live peer's draft instead of sending it", async () => {
    const a = await window("A", false);
    a.mode = "offline";
    a.saver.edit(task, "title", "from A", "Base");
    await pause();
    expect(a.saver.draftOf(task, "title")?.failed).toBeTruthy();
    const b = await window("B", false);
    await pause();
    await b.sync();
    await pause();
    expect(serverText(task).title).toBe("Base");
    expect(b.saver.draftOf(task, "title")).toMatchObject({ notes: "from A", conflict: true });
    expect(storedTexts()).toContain("from A");
  });
});

describe("BBP-250 finding 8: a draft that can't be copied", () => {
  it("leaves the original in storage", async () => {
    const long = `from A ${"x".repeat(200)}`;
    const a = await window("A"),
      b = await window("B");
    a.mode = "offline";
    a.saver.edit(task, "title", long, "Base");
    await pause();
    b.saver.edit(task, "title", "from B", "Base");
    await pause();
    a.close();
    quota.max = 100; // no room for a second copy of the draft
    const again = await window("A again");
    await pause();
    expect(again.saver.draftOf(task, "title")).toMatchObject({ notes: long, conflict: true });
    expect(storedTexts()).toContain(long);
    again.close();
    quota.max = Infinity;
    const third = await window("A third");
    await pause();
    expect(third.saver.draftOf(task, "title")).toMatchObject({ notes: long, conflict: true });
  });
});

describe("BBP-250 finding 9: a rename submitted offline", () => {
  it("tells the editor's owner it failed, and the draft keeps the typed title", async () => {
    const a = await window("A");
    a.mode = "offline";
    const failed = vi.fn();
    a.saver.save(task, "title", "Renamed offline", "Base", { failed });
    await settle();
    expect(failed).toHaveBeenCalledWith("Server unreachable");
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "Renamed offline" });
    expect(a.saver.draftOf(task, "title")?.failed).toBeTruthy();
    a.mode = "online";
    a.saver.retryField(task, "title");
    await pause();
    expect(serverText(task).title).toBe("Renamed offline");
  });
});

describe("undo on versions", () => {
  it("walks back two actions on one task, one undo at a time", async () => {
    const a = await window("A");
    await a.data.act({ kind: "setStatus", ids: [task], status: "done" });
    await a.data.act({ kind: "setPriority", ids: [task], priority: 2 });
    await a.sync();
    expect(await a.data.undo()).toBe(true);
    expect(await a.data.undo()).toBe(true);
    const t = server()
      .snapshot()
      .tasks.find((x) => x._id === task)!;
    expect([t.status, t.priority]).toEqual(["todo", 0]);
  });
});
