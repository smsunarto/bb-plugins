// @vitest-environment jsdom
// BBP-250 round 19 (#1): a deletion never discards unsaved text, whichever tab made it. A task this tab's own Undo,
// Redo or action takes away keeps its draft stored, as one deleted elsewhere does; Recently removed says so, and Restore
// brings the text back (to Keep mine). While an Undo or Redo of a task is out, its editors take no typing.
import { act, createElement, type FunctionComponent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Task } from "../../shared/types";
import type { MenuSpec } from "./store";
import {
  pause,
  resetServer,
  serverText,
  settle,
  storedTexts,
  window,
  type Win,
} from "./testing/windows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });

const make = (title: string) => ({
  title,
  notes: "saved notes",
  status: "todo" as const,
  priority: 0,
  tags: [],
  length: 60,
  link: "",
});
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const held = (w: Win, id: string) => w.data.getModel().task(id) as Task;
const draw = (el: FunctionComponent<{ t: Task }>, t: Task) =>
  act(() => root.render(createElement(el, { t })));
const typeInto = (input: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

/** A task deleted and its delete undone in a new tab: the Redo on its stack takes it away again. */
async function deletedAndUndone(title = "Card") {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make(title) }).taskId!;
  const w = await window("W");
  await w.data.act({ kind: "deleteTask", id });
  await w.sync();
  expect(await w.data.undo()).toBe(true);
  await w.sync();
  return { ws, id, w };
}

/** Recently removed's rows in the only tab open: [label, Restore label, title]. */
async function removedRows() {
  const actions = await import("./actions");
  actions.openTrash();
  await settle();
  const top = (await import("./store")).getUI().layers.at(-1) as { spec?: MenuSpec };
  return top.spec!.items("").map((o) => [o.label, o.sub, o.title]);
}

it("round 19, #1 (Board): the card's rename is read-only while Redo is out; Redo landing keeps the text it held", async () => {
  const { id, w } = await deletedAndUndone();
  const { TitleEdit } = await import("./TasksView");
  draw(TitleEdit, held(w, id));
  const input = host.querySelector("input")!;
  expect(input.readOnly).toBe(false);
  // Redo is out: the open editor turns read-only. Text that gets in anyway (a keystroke already on its way) is kept.
  w.mode = "holdRequest";
  const redo = w.data.redo();
  await settle();
  expect(w.data.isLocked(id)).toBe(true);
  expect(input.readOnly).toBe(true);
  typeInto(input, "Typed on the restored card");
  w.mode = "online";
  await w.release();
  expect(await redo).toBe(true);
  await w.sync();
  expect(w.data.isLocked(id)).toBe(false);
  // The card goes, and its editor with it: the text is kept, stored for a reload too.
  act(() => root.render(null));
  await pause();
  await w.sync();
  expect(storedTexts()).toContain("Typed on the restored card");
  w.close();
  const fresh = await window("Fresh");
  await settle();
  expect(await removedRows()).toContainEqual([
    "WS-1 Card",
    "Restore with text",
    "WS-1 Card, with unsaved text you typed in it",
  ]);
  await fresh.data.untrash((await fresh.data.trashPage("Card")).items);
  await fresh.sync();
  await pause();
  expect(fresh.saver.draftOf(id, "title")).toMatchObject({
    notes: "Typed on the restored card",
    conflict: true,
  });
  await fresh.saver.keepMine(id, "title");
  await pause();
  expect(serverText(id).title).toBe("Typed on the restored card");
});

for (const field of ["title", "notes"] as const)
  it(`round 19, #1 (detail ${field}): text that reaches the saver while Redo is out survives Redo, a reload and Restore`, async () => {
    const { id, w } = await deletedAndUndone("Task");
    w.mode = "holdRequest";
    const redo = w.data.redo();
    await settle();
    expect(w.data.isLocked(id)).toBe(true);
    const marker = `New typed ${field} after Redo`;
    w.type(id, field, marker);
    w.mode = "online";
    await w.release();
    expect(await redo).toBe(true);
    await pause();
    await w.sync();
    expect(storedTexts()).toContain(marker);
    w.close();
    const fresh = await window("Fresh");
    await settle();
    expect(fresh.saver.draftOf(id, field)?.notes).toBe(marker);
    await fresh.data.untrash((await fresh.data.trashPage("Task")).items);
    await fresh.sync();
    await pause();
    await fresh.saver.keepMine(id, field);
    await pause();
    expect(serverText(id)[field]).toBe(marker);
  });

it("round 19, #1: an own delete of a row with an open rename keeps the text, and Undo brings it back", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Card") }).taskId!;
  const w = await window("W");
  const { TitleEdit } = await import("./TasksView");
  draw(TitleEdit, held(w, id));
  typeInto(host.querySelector("input")!, "Typed, then deleted");
  // The delete goes as a bulk action would, the editor still open; then the row goes.
  w.data.act({ kind: "deleteTask", id });
  act(() => root.render(null));
  await pause();
  await w.sync();
  expect(storedTexts()).toContain("Typed, then deleted");
  expect(w.said()).not.toContain(
    "A task you were editing was deleted or moved to the trash. Your unsaved text is kept.",
  );
  // The rename the closing editor submitted never went (its task was gone): the first Undo drops that barrier, as
  // round 14 has it; the second undoes the delete.
  expect(await w.data.undo()).toBe(false);
  expect(w.said().at(-1)).toBe("Can't undo: that save wasn't confirmed");
  expect(await w.data.undo()).toBe(true);
  await w.sync();
  await pause();
  expect(w.saver.draftOf(id, "title")?.notes).toBe("Typed, then deleted");
});

for (const ending of ["refused", "offline"] as const)
  it(`round 19, #1: a Redo ${ending} leaves the row editable`, async () => {
    const { ws, id, w } = await deletedAndUndone();
    if (ending === "refused") ws.run({ kind: "setPriority", ids: [id], priority: 3 });
    else w.mode = "offline";
    await w.sync().catch(() => undefined);
    const redo = w.data.redo();
    expect(w.data.isLocked(id)).toBe(true);
    expect(await redo).toBe(false);
    expect(w.data.isLocked(id)).toBe(false);
  });

it("round 19: the replaced version's tooltip names it without braces", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make("Card") }).taskId!;
  ws.restore(ws.run({ kind: "updateTask", id, patch: { title: "Typed" } }).undo);
  await window("W");
  expect(await removedRows()).toContainEqual([
    "WS-1 Typed",
    "Restore version",
    "WS-1 Typed, the version an undo or redo replaced",
  ]);
});

it("round 19, #1: the rename dialog doesn't open on a task while its Redo is out", async () => {
  const { id, w } = await deletedAndUndone();
  w.mode = "holdRequest";
  const redo = w.data.redo();
  await settle();
  w.actions.renameTask(held(w, id));
  expect(w.said().at(-1)).toBe("Undo or Redo is saving this task. Try again when it's done");
  expect((await import("./store")).getUI().layers).toEqual([]);
  w.mode = "online";
  await w.release();
  expect(await redo).toBe(true);
});
