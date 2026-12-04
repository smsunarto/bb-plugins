// @vitest-environment jsdom
// BBP-250 round 20 (#2): a notification's draft action (Copy, Dismiss) acts only on the draft it was made for. A
// newer draft on the same task and field, such as text typed on after Restore, is never discarded by an older one.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  pause,
  resetServer,
  serverText,
  settle,
  storedTexts,
  Win,
  window,
} from "./testing/windows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const make = () => ({
  title: "Original title",
  notes: "Existing rich notes — 中文.".repeat(4400),
  priority: 0,
  tags: [],
  status: "todo" as const,
  length: 60,
  link: "",
});
const ONE = "Title before delete";
const TWO = "New text only after Restore";

// The reviewer's repro: a title typed while Redo takes the task away, a reload, Restore, and more typing; the reload's
// "deleted" notification is still up, and its Copy is pressed.
for (const actor of ["own", "peer"] as const)
  for (const withLocks of [true, false])
    it(`round 20, #2: the old notification's ${withLocks ? "Copy" : "Dismiss"} keeps the newer draft (${actor} delete)`, async () => {
      const ws = resetServer();
      const id = ws.run({ kind: "createTask", task: make() }).taskId!;
      const a = await window("A", withLocks);
      const b = actor === "own" ? a : await window("B", withLocks);
      await b.data.act({ kind: "deleteTask", id });
      await b.sync();
      expect(await b.data.undo()).toBe(true);
      await b.sync();
      await a.sync();
      if (actor === "peer") a.saver.edit(id, "title", ONE, a.seen(id, "title"), { editing: true });
      b.mode = "holdRequest";
      const redo = b.data.redo();
      await settle();
      if (actor === "own") a.saver.edit(id, "title", ONE, a.seen(id, "title"), { editing: true });
      b.mode = "online";
      await b.release();
      expect(await redo).toBe(true);
      await b.sync();
      await a.sync();
      expect(storedTexts()).toContain(ONE);
      a.close();
      const w = new Win("fresh");
      w.liveToasts = true;
      await w.open(withLocks);
      await settle();
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      const box = document.body.appendChild(document.createElement("div"));
      const root = createRoot(box);
      const { Toasts } = await import("./Toasts");
      act(() => root.render(createElement(Toasts)));
      await w.data.untrash((await w.data.trashPage("Original")).items);
      await w.sync();
      await pause();
      expect(w.saver.draftOf(id, "title")?.notes).toBe(ONE);
      w.type(id, "title", TWO);
      await pause();
      w.saver.flush(id, "title");
      await settle();
      const button = box.querySelector("div[role=alert] .toast-action") as HTMLButtonElement;
      act(() => button.click());
      await settle();
      act(() => root.unmount());
      box.remove();
      // Copy copied what the notification was about; the text typed since stays, stored for a reload too.
      if (withLocks) expect(w.copied.at(-1)).toBe(ONE);
      expect(w.saver.draftOf(id, "title")?.notes).toBe(TWO);
      expect(storedTexts()).toContain(TWO);
      w.close();
      const f = await window("last", withLocks);
      await pause();
      expect(storedTexts()).toContain(TWO);
      // Without Web Locks the closed tab's copy may still be read first (it's only copied, never handed over); the newer
      // text waits beside it.
      if (!withLocks) return;
      expect(f.saver.draftOf(id, "title")?.notes).toBe(TWO);
      await f.saver.keepMine(id, "title");
      await pause();
      expect(serverText(id).title).toBe(TWO);
    });

it("round 20, #2: the notification's action still drops the draft it was made for", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: make() }).taskId!;
  const a = await window("A");
  a.saver.edit(id, "title", ONE, a.seen(id, "title"), { editing: true });
  ws.run({ kind: "deleteTask", id });
  await a.sync();
  await pause();
  const copy = a.toasts.findLast((x) => x[3])?.[3] as { run(): void };
  copy.run();
  await settle();
  expect(a.copied.at(-1)).toBe(ONE);
  expect(a.saver.draftOf(id, "title")).toBeUndefined();
  expect(storedTexts()).not.toContain(ONE);
});

// Round 20 (#1): one busy state for a row while an Undo or Redo of it is out. Every editor of the row reads it
// (useLocked): the title, the description, the subtask fields; every action on the row is refused (data.ts busy), so
// the property controls and pickers do nothing. A subtask field's text is stored as it's typed (saver.ts keepLocal), so
// the row going loses none of it, and Restore brings it back.
const card = () => ({
  title: "Card",
  notes: "kept",
  status: "todo" as const,
  length: 60,
  priority: 0,
  tags: [],
  link: "",
});
const LOCKED = "Undo or Redo is saving this task. Try again when it's done";
const setValue = (el: HTMLTextAreaElement | HTMLInputElement, value: string) =>
  act(() => {
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

/** The task page's body for task `id` in `w`, drawn as the page draws it (gone when the task goes). */
async function page(w: Awaited<ReturnType<typeof window>>, id: string) {
  Object.assign(navigator, {
    platform: "Linux",
    userAgent: "Mozilla/5.0",
    vendor: "",
    maxTouchPoints: 0,
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { TaskBody } = await import("./Detail");
  function Live() {
    const task = w.data.useModel().task(id);
    return task ? createElement(TaskBody, { t: task }) : null;
  }
  await act(async () => {
    root.render(createElement(Live));
    await settle();
  });
  return {
    host,
    done: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

/** A task with one subtask, deleted and the delete undone: Redo takes it away again. */
async function undoneDelete() {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  ws.run({
    kind: "updateTask",
    id,
    patch: { checklist: [{ text: "Original item", done: false }] },
  });
  const w = await window("W");
  await w.data.act({ kind: "deleteTask", id });
  await w.sync();
  expect(await w.data.undo()).toBe(true);
  await w.sync();
  return { ws, id, w };
}

for (const existing of [false, true])
  it(`round 20, #1: while Redo is out every editor of the row is read-only; text that gets in anyway is restored (${existing ? "subtask rename" : "new subtask"})`, async () => {
    const { ws, id, w } = await undoneDelete();
    const { host, done } = await page(w, id);
    try {
      w.mode = "holdRequest";
      let p!: Promise<boolean>;
      await act(async () => {
        p = w.data.redo();
        await settle();
      });
      expect(w.data.isLocked(id)).toBe(true);
      if (existing) act(() => host.querySelector<HTMLElement>(".subtask-text")!.click());
      // Every text field the row shows takes no typing: one rule, not a list of inputs.
      const fields = [...host.querySelectorAll<HTMLElement>("textarea, input, [contenteditable]")];
      expect(fields.length).toBeGreaterThan(2);
      for (const f of fields)
        if (f instanceof HTMLTextAreaElement || f instanceof HTMLInputElement)
          expect([f.className, f.readOnly || f.disabled]).toEqual([f.className, true]);
        else expect(f.getAttribute("contenteditable")).toBe("false");
      // Every property control is refused, and opens nothing.
      const props = [...host.querySelectorAll<HTMLButtonElement>(".tp-prop")];
      expect(props.length).toBeGreaterThan(4);
      const { getUI } = await import("./store");
      for (const b of props) {
        act(() => b.click());
        expect(w.said().at(-1)).toBe(LOCKED);
        expect(getUI().layers).toEqual([]);
      }
      // Text that gets in anyway (a keystroke already on its way) is stored, not held by the field alone.
      const el = host.querySelector<HTMLTextAreaElement>(
        existing ? "[data-subtask] .subtask-field" : ".subtask-add textarea",
      )!;
      const marker = `unique ${existing ? "existing" : "new"} subtask typed`;
      setValue(el, marker);
      expect(storedTexts()).toContain(marker);
      await act(async () => {
        w.mode = "online";
        await w.release();
        expect(await p).toBe(true);
        await w.sync();
      });
      expect(host.querySelector(".subtask-field")).toBeNull();
      expect(storedTexts()).toContain(marker);
    } finally {
      done();
    }
    w.close();
    const fresh = await window("New");
    await settle();
    const rows = (await fresh.data.trashPage("Card")).items;
    await fresh.data.untrash(rows);
    await fresh.sync();
    expect(ws.snapshot().tasks[0]!.checklist.map((i) => i.text)).toEqual(["Original item"]);
    // Restored, the task page shows the text in the field it was typed in.
    const again = await page(fresh, id);
    try {
      const el = again.host.querySelector<HTMLTextAreaElement>(
        existing ? "[data-subtask] .subtask-field" : ".subtask-add textarea",
      )!;
      expect(el.value).toBe(`unique ${existing ? "existing" : "new"} subtask typed`);
      expect(el.readOnly).toBe(false);
    } finally {
      again.done();
    }
  });

for (const existing of [false, true])
  it(`round 20, #1: subtask text typed before the press keeps the row: Redo has nothing to put back (${existing ? "rename" : "new"})`, async () => {
    const { ws, id, w } = await undoneDelete();
    const { host, done } = await page(w, id);
    try {
      if (existing) act(() => host.querySelector<HTMLElement>(".subtask-text")!.click());
      const el = host.querySelector<HTMLTextAreaElement>(
        existing ? "[data-subtask] .subtask-field" : ".subtask-add textarea",
      )!;
      setValue(el, "typed before Redo");
      await act(async () => {
        expect(await w.data.redo()).toBe(false);
        await settle();
      });
      expect(w.said().at(-1)).toBe("Nothing to redo");
      expect(ws.snapshot().tasks.map((x) => x._id)).toEqual([id]);
      expect(el.value).toBe("typed before Redo");
      expect(storedTexts()).toContain("typed before Redo");
    } finally {
      done();
    }
  });

it("round 20, #1: subtask text keeps the task its Undo would trash, as a title draft does", async () => {
  resetServer();
  const w = await window("W");
  const id = (await w.data.act({ kind: "createTask", task: card() }))!.taskId!;
  await w.sync();
  const { host, done } = await page(w, id);
  try {
    setValue(host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!, "unsent subtask");
    await act(async () => {
      expect(await w.data.undo()).toBe(false);
    });
    expect(w.said().at(-1)).toBe("Can't undo: this task has text that isn't saved yet");
    expect(w.data.getModel().task(id)).toBeDefined();
    // Added, it's written and the store lets it go; then Undo goes ahead.
    act(() => {
      host
        .querySelector<HTMLTextAreaElement>(".subtask-add textarea")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      await w.sync();
    });
    expect(storedTexts()).not.toContain("unsent subtask");
    expect(w.saver.retained().locals).toBe(0);
  } finally {
    done();
  }
});

it("round 20, #1: a subtask rename Escape drops what the store kept", async () => {
  const { id, w } = await undoneDelete();
  const { host, done } = await page(w, id);
  try {
    act(() => host.querySelector<HTMLElement>(".subtask-text")!.click());
    const el = host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!;
    setValue(el, "never mind");
    expect(storedTexts()).toContain("never mind");
    act(() => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(storedTexts()).not.toContain("never mind");
    expect(w.saver.retained().locals).toBe(0);
  } finally {
    done();
  }
});

it("round 20, #2: a newer draft on a task deleted again gets its own notification", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: { ...make(), notes: "short" } }).taskId!;
  const a = await window("A");
  const GONE =
    "A task you were editing was deleted or moved to the trash. Your unsaved text is kept.";
  const gone = () => a.said().filter((x) => x === GONE).length;
  a.saver.edit(id, "title", ONE, a.seen(id, "title"), { editing: true });
  ws.run({ kind: "deleteTask", id });
  await a.sync();
  await pause();
  expect(gone()).toBe(1);
  await a.data.untrash((await a.data.trashPage("Original")).items);
  await a.sync();
  a.saver.edit(id, "title", TWO, a.saver.shownOf(id, "title", "rename"), { editing: true });
  ws.run({ kind: "deleteTask", id });
  await a.sync();
  await pause();
  expect(gone()).toBe(2);
  // The first notification's Copy now copies its own text and leaves the newer draft.
  (a.toasts.find((x) => x[0] === GONE)![3] as { run(): void }).run();
  await settle();
  expect(a.copied.at(-1)).toBe(ONE);
  expect(a.saver.draftOf(id, "title")?.notes).toBe(TWO);
});

it("round 20, #1: the list's subtask add is the same kept text, read-only while Redo is out", async () => {
  const { id, w } = await undoneDelete();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { SubAdd } = await import("./TasksView");
  function Live() {
    const task = w.data.useModel().task(id);
    return task ? createElement(SubAdd, { t: task, D: { prio: false, id: false } as never }) : null;
  }
  try {
    await act(async () => {
      root.render(createElement(Live));
      await settle();
    });
    w.mode = "holdRequest";
    let p!: Promise<boolean>;
    await act(async () => {
      p = w.data.redo();
      await settle();
    });
    expect(host.querySelector<HTMLInputElement>("input")!.readOnly).toBe(true);
    await act(async () => {
      w.mode = "online";
      await w.release();
      expect(await p).toBe(true);
    });
    // Undone again, the field keeps what's typed, as the task page's add field does (the same kept text).
    expect(await w.data.undo()).toBe(true);
    await act(async () => {
      await w.sync();
    });
    const input = host.querySelector<HTMLInputElement>("input")!;
    expect(input.readOnly).toBe(false);
    setValue(input, "list subtask text");
    expect(storedTexts()).toContain("list subtask text");
    expect(w.saver.retained().locals).toBe(1);
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(w.saver.retained().locals).toBe(0);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

for (const which of ["link picker", "rename dialog"] as const)
  it(`round 20, #1: a ${which} opened before Redo keeps its text: the pick is refused while Redo is out`, async () => {
    const { ws, id, w } = await undoneDelete();
    const store = await import("./store");
    store.setUI({ sel: { kind: "task", id } });
    if (which === "link picker") w.actions.pick("link");
    else w.actions.renameTask(w.data.getModel().task(id)!);
    const spec = (store.getUI().layers.at(-1) as { spec: import("./store").MenuSpec }).spec;
    expect(spec.rows).toEqual([id]);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const { Menu } = await import("./layers/Menu");
    Element.prototype.scrollIntoView ??= () => undefined;
    try {
      await act(async () => {
        root.render(createElement(Menu, { spec }));
        await settle();
      });
      const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!;
      const typed = which === "link picker" ? "https://example.com/r20" : "Renamed in the dialog";
      setValue(field, typed);
      w.mode = "holdRequest";
      let p!: Promise<boolean>;
      await act(async () => {
        p = w.data.redo();
        await settle();
      });
      expect(field.readOnly).toBe(true);
      act(() => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      expect(w.said().at(-1)).toBe(LOCKED);
      // Still open, with what was typed.
      expect(store.getUI().layers.at(-1)).toMatchObject({ spec });
      expect(field.value).toBe(typed);
      await act(async () => {
        w.mode = "online";
        await w.release();
        expect(await p).toBe(true);
        await w.sync();
      });
      expect(ws.snapshot().tasks).toEqual([]);
    } finally {
      act(() => root.unmount());
      host.remove();
      store.setUI({ layers: [], sel: null });
    }
  });

it("round 20, #1: a kept subtask rename whose subtask changed moves to the add field, so it can be cleared", async () => {
  const { ws, id, w } = await undoneDelete();
  const { host, done } = await page(w, id);
  try {
    act(() => host.querySelector<HTMLElement>(".subtask-text")!.click());
    setValue(
      host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!,
      "my rename",
    );
    done();
    // A peer replaces the subtask with another before this page shows it again.
    const gone = ws.snapshot().tasks.find((t) => t._id === id)!.checklist[0]!.id!;
    ws.run({
      kind: "updateTask",
      id,
      patch: {
        subtasks: [
          { id: gone, remove: true },
          { add: { id: "s_peer", text: "Peer's item", done: false } },
        ],
      },
    });
    await w.sync();
    const again = await page(w, id);
    try {
      expect(again.host.querySelector("[data-subtask] .subtask-field")).toBeNull();
      const add = again.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!;
      expect(add.value).toBe("my rename");
      setValue(add, "");
      expect(w.saver.retained().locals).toBe(0);
      expect(await w.data.redo()).toBe(false);
    } finally {
      again.done();
    }
  } catch (e) {
    done();
    throw e;
  }
});

for (const notes of ["", "kept"])
  it(`round 20, #1: a task page opened while its Redo is out is read-only from the start (description ${notes ? "set" : "empty"})`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: { ...card(), notes } }).taskId!;
    const w = await window("W");
    await w.data.act({ kind: "deleteTask", id });
    await w.sync();
    expect(await w.data.undo()).toBe(true);
    await w.sync();
    w.mode = "holdRequest";
    const p = w.data.redo();
    await settle();
    const { host, done } = await page(w, id);
    try {
      await act(async () => {
        await settle();
      });
      const desc = host.querySelector<HTMLElement>(".tp-notes")!;
      expect(desc.getAttribute("contenteditable")).toBe("false");
      expect(host.querySelector<HTMLTextAreaElement>(".tp-title")!.readOnly).toBe(true);
      expect(host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.readOnly).toBe(true);
      await act(async () => {
        w.mode = "online";
        await w.release();
        expect(await p).toBe(true);
      });
    } finally {
      done();
    }
  });

for (const withLocks of [true, false])
  it(`round 20, #1: kept subtask text survives reloads and goes once added (${withLocks ? "Web Locks" : "no Web Locks"})`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: card() }).taskId!;
    let w = await window("W", withLocks);
    let shown = await page(w, id);
    setValue(
      shown.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!,
      "kept across reloads",
    );
    shown.done();
    for (const n of [1, 2]) {
      w.close();
      w = await window(`reload ${n}`, withLocks);
      await pause();
      shown = await page(w, id);
      expect(shown.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.value).toBe(
        "kept across reloads",
      );
      if (n === 2)
        act(() => {
          shown.host
            .querySelector<HTMLTextAreaElement>(".subtask-add textarea")!
            .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
      shown.done();
    }
    await w.sync();
    expect(ws.snapshot().tasks[0]!.checklist.map((i) => i.text)).toEqual(["kept across reloads"]);
    expect(storedTexts()).not.toContain("kept across reloads");
    w.close();
    const last = await window("last", withLocks);
    await pause();
    expect(last.saver.retained().locals).toBe(0);
    shown = await page(last, id);
    expect(shown.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.value).toBe("");
    shown.done();
  });
