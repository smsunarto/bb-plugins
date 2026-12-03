// BBP-250 round 1 review: the reviewer's probes, in real tabs (testing/windows.ts). Each is named after the finding it
// reproduces. One rule covers them: versions decide whether a save is confirmed, unchanged or in conflict, never text,
// and typed text is stored before anything replaces it. The inline rename's (finding 4): rowTitle.test.tsx.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t as tr } from "../../shared/i18n";
import {
  pause,
  quota,
  resetServer,
  serverText,
  settle,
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

describe("round 1, finding 1: a rename editor carries the version it opened on", () => {
  it("refuses a rename over a title changed and changed back while the editor was open", async () => {
    const a = await window("A"),
      b = await window("B");
    const shown = a.saver.shownOf(task, "title", "rename"); // the Rename menu opens on Base
    b.saver.save(task, "title", "Other", b.seen(task, "title"));
    await pause();
    b.saver.save(task, "title", "Base", b.seen(task, "title"));
    await pause();
    await a.sync();
    const ask = vi.fn();
    a.saver.save(task, "title", "mine", shown, { conflict: ask });
    await pause();
    expect(serverText(task).title).toBe("Base");
    expect(ask).toHaveBeenCalled();
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "mine", conflict: true });
  });
});

describe("round 1, finding 2: a save is confirmed by its version, not by text that reads the same", () => {
  it("keeps a revert typed over an acknowledged title while the page's read is stale", async () => {
    const a = await window("A");
    a.mode = "holdReply";
    a.saver.save(task, "title", "First", a.seen(task, "title"));
    await settle();
    a.mode = "offline"; // the reply arrives, the read after it can't
    await a.release();
    expect(serverText(task).title).toBe("First");
    expect(a.shows(task, "title")).toBe("First");
    a.saver.save(task, "title", "Base", a.seen(task, "title"));
    await pause();
    // The page's stale snapshot still reads "Base"; that doesn't confirm the revert.
    expect(a.saver.draftOf(task, "title")?.notes).toBe("Base");
    expect(storedTexts()).toContain("Base");
    await a.reconnect();
    await pause();
    expect(serverText(task).title).toBe("Base");
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
  });
});

describe("round 1, finding 3: setting a draft aside is stored and checked before it's replaced", () => {
  /** Leaves a long draft of A's waiting for Keep mine over B's "Remote", with storage too full for a second copy. */
  async function conflicted() {
    const a = await window("A"),
      b = await window("B");
    const old = "x".repeat(1000);
    a.mode = "offline";
    a.type(task, "title", old);
    await pause();
    b.type(task, "title", "Remote");
    await pause();
    await a.reconnect();
    await pause();
    expect(a.saver.draftOf(task, "title")?.conflict).toBe(true);
    quota.max = 500; // no room for a second copy of the old draft
    return { a, old };
  }

  it("keeps the original, and says so with a Copy, when typing over it finds no room for the set-aside copy", async () => {
    const { a, old } = await conflicted();
    expect(
      a.saver.edit(task, "title", "Replacement", a.saver.shownOf(task, "title", "rename")),
    ).toBeNull();
    expect(storedTexts()).toContain(old);
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: old, conflict: true });
    const [said, , , copy] = a.toasts.at(-1) as [string, boolean, string, { run: () => void }];
    expect(said).toBe(tr("tasks.save.noRoom", { what: tr("tasks.save.title") }));
    copy.run();
    await settle();
    expect(a.copied).toEqual(["Replacement"]);
  });

  it("round 2, finding 7: Retry after a storage refusal saves the refused rename over the revision it opened on", async () => {
    // The reviewer's repro; the failed hook now hands over its Retry.
    const { a, old } = await conflicted();
    let again: (() => void) | undefined;
    a.saver.save(task, "title", "Replacement", a.saver.shownOf(task, "title", "rename"), {
      failed: (_error, retry) => (again = retry),
    });
    await pause();
    expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: old, conflict: true });
    quota.max = Infinity;
    again!();
    await pause();
    expect(serverText(task).title).toBe("Replacement");
    // The draft that was waiting is set aside, stored, for the next page to ask about.
    expect(storedTexts()).toContain(old);
  });
});

describe("round 2, finding 7, through the app: the rename's Retry toast", () => {
  it("saves the refused rename, not the draft that was waiting", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "offline";
    a.type(task, "title", "x".repeat(1000));
    await pause();
    b.type(task, "title", "Remote");
    await pause();
    await a.reconnect();
    await pause();
    quota.max = 500;
    a.actions.renameTitle(task, "Replacement", a.saver.shownOf(task, "title", "rename"));
    await pause();
    const [, , , retry] = a.toasts.at(-1) as [
      string,
      boolean,
      string,
      { label: string; run: () => void },
    ];
    expect(retry.label).toBe(tr("tasks.save.retry"));
    quota.max = Infinity;
    retry.run();
    await pause();
    expect(serverText(task).title).toBe("Replacement");
  });
});

describe("round 1, finding 5: retries keep the version the save was typed over", () => {
  it("lands after more failed attempts than the write ids a draft keeps", async () => {
    const a = await window("A");
    a.mode = "offline";
    a.saver.save(task, "title", "Rename", a.seen(task, "title"), {
      sent: (p) => a.data.undoable(p, "Renamed"),
    });
    await pause();
    for (let n = 0; n < 12; n++) {
      a.saver.retryField(task, "title");
      await settle();
    }
    await a.reconnect();
    await pause();
    expect(serverText(task).title).toBe("Rename");
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
    // Round 13: the failed save was dropped from history, and a retry, landed or not, never adds it back.
    expect(await a.data.undo()).toBe(false);
    await pause();
    expect(serverText(task).title).toBe("Rename");
  });
});

describe("round 1, finding 6: a rename's retry keeps its callbacks", () => {
  it("a retried rename lands, and isn't undoable (round 13: its save wasn't confirmed)", async () => {
    const a = await window("A");
    a.mode = "offline";
    a.saver.save(task, "title", "Rename", a.seen(task, "title"), {
      sent: (p) => a.data.undoable(p, "Renamed"),
    });
    await pause();
    a.mode = "online";
    a.saver.retryField(task, "title");
    await pause();
    expect(serverText(task).title).toBe("Rename");
    expect(await a.data.undo()).toBe(false);
    await pause();
    expect(serverText(task).title).toBe("Rename");
  });

  it("a failed rename that meets a conflict on reconnect opens Keep mine / Use theirs", async () => {
    const a = await window("A"),
      b = await window("B");
    a.mode = "offline";
    const conflict = vi.fn();
    a.saver.save(task, "title", "Mine", a.seen(task, "title"), { conflict });
    await pause();
    b.saver.save(task, "title", "Peer", b.seen(task, "title"));
    await pause();
    await a.reconnect();
    await pause();
    expect(a.saver.draftOf(task, "title")?.conflict).toBe(true);
    expect(conflict).toHaveBeenCalled();
  });

  it("a failed attempt leaves nothing to undo: the press says the save wasn't confirmed", async () => {
    // Round 11: a failed save no longer holds Undo; its text stays the draft's, for Retry.
    const a = await window("A");
    a.mode = "offline";
    a.saver.save(task, "title", "Rename", a.seen(task, "title"), {
      sent: (p) => a.data.undoable(p, "Renamed"),
    });
    await pause();
    a.mode = "online";
    expect(await a.data.undo()).toBe(false);
    expect(a.said()).toContain("Can't undo: that save wasn't confirmed");
    expect(a.saver.draftOf(task, "title")?.failed).toBeTruthy();
  });
});

describe("round 1 follow-up: an answered save names the field's version, not the store's revision", () => {
  it("keeps typing after a save of text the field already held, without a conflict", async () => {
    const a = await window("A");
    a.type(task, "notes", "other field"); // moves the store's revision past the title's version
    await pause();
    await a.sync();
    let shown = a.type(task, "title", "Basex");
    shown = a.type(task, "title", "Base", shown); // typed back before the pause: a save of what's there
    await pause();
    a.type(task, "title", "Base!", shown);
    await pause();
    expect(serverText(task).title).toBe("Base!");
    expect(a.saver.draftOf(task, "title")).toBeUndefined();
  });
});

describe("round 1 follow-up: a keystroke storage can't hold", () => {
  it("leaves the draft already stored as it was", async () => {
    const a = await window("A");
    a.mode = "offline";
    const shown = a.type(task, "title", "stored text");
    await pause();
    expect(storedTexts()).toContain("stored text");
    quota.max = 50; // full: the next keystroke and retry can't be stored
    a.type(task, "title", `stored text ${"y".repeat(100)}`, shown);
    a.saver.retryField(task, "title");
    await pause();
    expect(storedTexts()).toEqual(["stored text"]);
  });
});
