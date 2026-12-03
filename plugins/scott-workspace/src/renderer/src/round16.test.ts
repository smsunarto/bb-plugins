// BBP-250 round 16. A Keep mine on the task page is its own step on the undo stack, so the next Undo puts back what
// it wrote over and never reaches an earlier, unrelated step. The trash never loses a copy, and Restore never rests on
// a toast alone: "Recently trashed" lists what's there, and a failed Restore keeps its action.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "./data";
import type { MenuSpec } from "./store";
import { pause, resetServer, server, settle, storedTexts, window } from "./testing/windows";

const make = (title: string, notes = "") => ({
  title,
  notes,
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  link: "",
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

for (const field of ["notes", "title"] as const)
  it(`round 16, fix 1: a task-page Keep mine (${field}) is its own step; Undo puts back what it wrote over, never another task's rename`, async () => {
    const ws = resetServer();
    const aId = ws.run({ kind: "createTask", task: make("A") }).taskId!;
    const bId = ws.run({ kind: "createTask", task: make("B") }).taskId!;
    const w = await window("First"),
      peer = await window("Second"),
      shown = w.seen(aId, field);
    peer.saver.edit(aId, field, "Peer", peer.seen(aId, field));
    await pause();
    await w.sync();
    w.saver.edit(aId, field, "Mine", shown);
    await pause();
    expect(w.saver.draftOf(aId, field)?.conflict).toBe(true);
    w.actions.renameTitle(bId, "Only copy of typed title", w.seen(bId, "title"));
    await pause();
    await w.sync();
    expect(ws.docs.get<{ title: string }>("tasks", bId)?.title).toBe("Only copy of typed title");
    await w.saver.keepMine(aId, field);
    await pause();
    await w.sync();
    expect(ws.docs.get<Record<string, string>>("tasks", aId)?.[field]).toBe("Mine");
    expect(await w.data.undo()).toBe(true);
    await w.sync();
    // The Undo was the Keep mine's: the other window's text is back, and B's rename stays.
    expect(ws.docs.get<Record<string, string>>("tasks", aId)?.[field]).toBe("Peer");
    expect(ws.docs.get<{ title: string }>("tasks", bId)?.title).toBe("Only copy of typed title");
    expect(storedTexts()).not.toContain("Only copy of typed title");
    // The next Undo is B's rename, as it was before the Keep mine.
    expect(await w.data.undo()).toBe(true);
    await w.sync();
    expect(ws.docs.get<{ title: string }>("tasks", bId)?.title).toBe("B");
  });

type Tab = Awaited<ReturnType<typeof window>>;
type Action = { label: string; run: () => void };
const notes = () =>
  server()
    .snapshot()
    .tasks.map((x) => x.notes)
    .sort();
/** The real store this tab's modules use, as the page shows it. */
const storeOf = async (w: Tab) => {
  w.liveToasts = true;
  return import("./store");
};

it("round 16, fix 3: two creations undone in a row show one toast, Moved 2 to trash, whose Restore brings both back", async () => {
  resetServer();
  const w = await window("A");
  const ui = await storeOf(w);
  await w.data.act({ kind: "createTask", task: make("X", "original X") });
  await w.data.act({ kind: "createTask", task: make("Y", "original Y") });
  await settle();
  await w.data.undo();
  await settle();
  await w.data.undo();
  await settle();
  const shown = ui.getUI().toasts.filter((x) => x.action?.label === "Restore");
  expect(shown.map((x) => x.msg)).toEqual(["Moved 2 to trash"]);
  shown[0]!.action!.run();
  await settle();
  await w.sync();
  expect(notes()).toEqual(["original X", "original Y"]);
});

it("round 16, fix 3: a Restore that fails keeps its action, which works once the tab is back online", async () => {
  resetServer();
  const w = await window("A");
  await w.data.act({ kind: "createTask", task: make("A", "only copy") });
  await settle();
  await w.data.undo();
  await settle();
  w.mode = "offline";
  (w.toasts.findLast((x) => x[0] === "Moved to trash")![3] as Action).run();
  await settle();
  const failed = w.toasts.at(-1)!;
  expect(failed[2]).toBe("error");
  expect((failed[3] as Action).label).toBe("Restore");
  await w.reconnect();
  (failed[3] as Action).run();
  await settle();
  await w.sync();
  expect(notes()).toEqual(["only copy"]);
});

it("round 16, fix 3: an undo whose reply is lost leaves no toast, and Recently trashed (Display) restores the task", async () => {
  const ws = resetServer();
  const w = await window("A");
  const id = (await w.data.act({ kind: "createTask", task: make("Meeting", "only copy") }))!
    .taskId!;
  const c = (w as unknown as { client(): Client }).client();
  w.data.connect({
    ...c,
    restore: async (...a: Parameters<Client["restore"]>) => {
      await c.restore(...a);
      throw Object.assign(new Error("connection lost"), { code: "transport_error" });
    },
  });
  await settle();
  expect(await w.data.undo()).toBe(false);
  expect(w.toasts.some((x) => x[0] === "Moved to trash")).toBe(false);
  expect(ws.docs.trashed(id)).toBeTruthy();
  w.data.connect(c);
  const ui = await import("./store");
  w.actions.openTrash();
  // Round 17: the list opens at once and fills in when the trash is read.
  await settle();
  const top = ui.getUI().layers.at(-1) as { type: string; spec: MenuSpec };
  expect(top.type).toBe("menu");
  const rows = top.spec.items("");
  expect(rows.map((r) => [r.label, r.sub])).toEqual([["WS-1 Meeting", "Restore"]]);
  rows[0]!.run();
  await settle();
  await w.sync();
  expect(notes()).toEqual(["only copy"]);
  expect(ws.docs.inTrash(id)).toBe(false);
});
