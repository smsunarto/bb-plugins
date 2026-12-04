// @vitest-environment jsdom
// BBP-291 (BBP-250 round 21, Highs 1–5): text typed in a subtask field or in the Add link and rename dialogs is never
// lost and never submitted without the person choosing to. Two rules in saver.ts cover them: a kept text's stored copy
// goes only once its write is confirmed (and another tab's copy only while it still holds what was copied), and text
// this page didn't type itself (adopted from another tab, or moved by the page) is never submitted on its own.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newSubtaskId, subtaskEdit } from "../../shared/ops";
import type { ChecklistItem } from "../../shared/types";
import { STALE_PAGE } from "../../server/lib";
import { quota, resetServer, settle, storedTexts, window } from "./testing/windows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

type Tab = Awaited<ReturnType<typeof window>>;

const card = () => ({
  title: "Card",
  notes: "kept",
  status: "todo" as const,
  length: 60,
  priority: 0,
  tags: [],
  link: "",
});
const MARK = "仕事 🧪 — exact subtask text";

const setValue = (el: HTMLTextAreaElement | HTMLInputElement, value: string) =>
  act(() => {
    el.focus();
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (el: Element, key: string) =>
  act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));

function stubBrowser(): void {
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
  Element.prototype.scrollIntoView ??= () => undefined;
}

/** Draws `el` for tab `w` while its task exists. Call it before a later tab opens: it binds to the newest modules. */
async function draw(w: Tab, id: string, which: "page" | "list") {
  stubBrowser();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { TaskBody } = await import("./Detail");
  const { SubAdd } = await import("./TasksView");
  function Live() {
    const task = w.data.useModel().task(id);
    if (!task) return null;
    return which === "page"
      ? createElement(TaskBody, { t: task })
      : createElement(SubAdd, { t: task, D: { prio: false, id: false } as never });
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
const page = (w: Tab, id: string) => draw(w, id, "page");

/** A task with one subtask, made by the server. */
function withItem(): { ws: ReturnType<typeof resetServer>; id: string } {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  ws.run({
    kind: "updateTask",
    id,
    patch: { checklist: [{ text: "Original item", done: false }] },
  });
  return { ws, id };
}

/**
 * Another window turns task `id`'s subtasks into `after` as a current page does, by id: removes, adds (a subtask
 * without an id is a new one), field writes, then moves.
 */
function peerTo(
  ws: ReturnType<typeof resetServer>,
  id: string,
  given: { id?: string; text: string; done: boolean }[],
): void {
  const now = ws.snapshot().tasks.find((t) => t._id === id)!.checklist;
  const after = given.map((y) => (y.id ? y : { ...y, id: newSubtaskId() })) as ChecklistItem[];
  const edits = [
    ...now.filter((x) => !after.some((y) => y.id === x.id)).map((x) => subtaskEdit(x, null)),
    ...after
      .filter((y) => !now.some((x) => x.id === y.id))
      .map((y) => ({ add: y as ChecklistItem & { id: string } })),
    ...now.flatMap((x) => {
      const y = after.find((z) => z.id === x.id);
      const e = y && subtaskEdit(x, y);
      return e && "set" in e && Object.keys(e.set).length ? [e] : [];
    }),
  ];
  if (edits.length) ws.run({ kind: "updateTask", id, patch: { subtasks: edits } });
  for (let i = after.length - 1; i >= 0; i--)
    ws.run({
      kind: "updateTask",
      id,
      patch: { subtasks: [{ id: after[i]!.id!, move: true, before: after[i + 1]?.id ?? null }] },
    });
}

/** Every text field's value in `host`. */
const values = (host: HTMLElement): string[] =>
  [...host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].map(
    (f) => f.value,
  );

// High 1: a subtask add or rename sent while offline keeps its text until the server has it.
for (const where of ["page add", "page rename", "list add"] as const)
  it(`round 21, #1: a failed subtask write keeps its text (${where})`, async () => {
    const { ws, id } = withItem();
    const w = await window("W");
    const shown = await draw(w, id, where === "list add" ? "list" : "page");
    if (where === "page rename")
      act(() => shown.host.querySelector<HTMLElement>(".subtask-text")!.click());
    const field = shown.host.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      where === "page rename"
        ? "[data-subtask] .subtask-field"
        : where === "page add"
          ? ".subtask-add textarea"
          : "input",
    )!;
    setValue(field, MARK);
    w.mode = "offline";
    await act(async () => {
      press(field, "Enter");
      await settle();
    });
    // The write failed: nothing on the server, and the text is still stored, and shown again for another try.
    expect(JSON.stringify(ws.snapshot().tasks[0]!.checklist)).not.toContain(MARK);
    expect(storedTexts()).toContain(MARK);
    if (where !== "list add") expect(values(shown.host)).toContain(MARK);
    shown.done();
    w.close();
    const fresh = await window("Reload");
    const again = await page(fresh, id);
    expect(values(again.host)).toContain(MARK);
    again.done();
  });

it("round 21, #1: a confirmed subtask add lets its stored text go; a newer text typed meanwhile stays", async () => {
  const { ws, id } = withItem();
  const w = await window("W");
  const shown = await page(w, id);
  const add = shown.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!;
  setValue(add, "first");
  w.mode = "holdReply";
  press(add, "Enter");
  // The field is free for the next one at once; the first stays stored until its write is answered.
  expect(add.value).toBe("");
  setValue(add, "second");
  expect(storedTexts()).toEqual(expect.arrayContaining(["first", "second"]));
  w.mode = "online";
  await act(async () => {
    await w.release();
  });
  expect(ws.snapshot().tasks[0]!.checklist.map((i) => i.text)).toContain("first");
  expect(storedTexts()).not.toContain("first");
  expect(storedTexts()).toContain("second");
  expect(add.value).toBe("second");
  expect(w.saver.retained()).toMatchObject({ localSent: 0, localSources: 0, localAlso: 0 });
  shown.done();
});

// High 2: without Web Locks a tab copies another's text; adding the copy leaves the owner's newer text alone.
it("round 21, #2: adding a copied subtask text keeps the owner's newer text", async () => {
  const { ws, id } = withItem();
  const a = await window("A", false);
  a.saver.keepLocal(id, "subtask", { text: "old title" });
  const b = await window("B", false);
  const B = await page(b, id);
  const add = B.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!;
  expect(add.value).toBe("old title");
  // The owner types on after the copy was made.
  a.saver.keepLocal(id, "subtask", { text: MARK });
  await act(async () => {
    press(add, "Enter");
    await settle();
    await b.sync();
  });
  expect(ws.snapshot().tasks[0]!.checklist.map((i) => i.text)).toContain("old title");
  expect(storedTexts()).toContain(MARK);
  expect(b.saver.retained()).toMatchObject({ localSent: 0, localSources: 0 });
  B.done();
  a.close();
  b.close();
  const c = await window("C", false);
  const C = await page(c, id);
  expect(values(C.host)).toContain(MARK);
  C.done();
});

// High 3: an unfinished rename copied from another tab is only submitted when the person here chooses to.
it("round 21, #3: an adopted subtask rename isn't saved on blur, only on Enter", async () => {
  const { ws, id } = withItem();
  const a = await window("A", false);
  const sub = ws.snapshot().tasks[0]!.checklist[0]!.id!;
  a.saver.keepLocal(id, `subtask-edit-${sub}-a`, { text: MARK, opened: "Original item", sub });
  const b = await window("B", false);
  const B = await page(b, id);
  const field = B.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!;
  expect(field.value).toBe(MARK);
  // Moving on to another field submits nothing.
  await act(async () => {
    field.focus();
    B.host.querySelector<HTMLTextAreaElement>(".tp-title")!.focus();
    await settle();
    await b.sync();
  });
  expect(ws.snapshot().tasks[0]!.checklist[0]!.text).toBe("Original item");
  expect(storedTexts()).toContain(MARK);
  const still = B.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!;
  expect(still.value).toBe(MARK);
  // Enter is the person's choice: it saves.
  await act(async () => {
    still.focus();
    press(still, "Enter");
    await settle();
    await b.sync();
  });
  expect(ws.snapshot().tasks[0]!.checklist[0]!.text).toBe(MARK);
  B.done();
});

it("round 21, #3: the list's add field doesn't add adopted text on blur", async () => {
  const { ws, id } = withItem();
  const a = await window("A", false);
  a.saver.keepLocal(id, "subtask", { text: MARK });
  const b = await window("B", false);
  const L = await draw(b, id, "list");
  const input = L.host.querySelector<HTMLInputElement>("input")!;
  expect(input.value).toBe(MARK);
  await act(async () => {
    input.focus();
    input.blur();
    await settle();
    await b.sync();
  });
  expect(ws.snapshot().tasks[0]!.checklist.map((i) => i.text)).toEqual(["Original item"]);
  expect(storedTexts()).toContain(MARK);
  L.done();
});

// High 4: a kept rename whose subtask changed moves into the add field; its stored copy goes only once the joined text
// is stored.
it("round 21, #4: a rename moved into the add field keeps its stored copy when storage can't take the join", async () => {
  const { ws, id } = withItem();
  const w = await window("W");
  const A = await page(w, id);
  const aText = "Add draft " + "a".repeat(120),
    rText = "Rename draft " + "r".repeat(120);
  setValue(A.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!, aText);
  act(() => A.host.querySelector<HTMLElement>(".subtask-text")!.click());
  setValue(A.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!, rText);
  expect(storedTexts()).toEqual(expect.arrayContaining([aText, rText]));
  A.done();
  // The peer replaces the subtask with a new one: the rename's subtask is gone.
  peerTo(ws, id, [{ text: "peer rename", done: false }]);
  await w.sync();
  // Room for each text alone, not for both together.
  quota.max = 250;
  const B = await page(w, id);
  expect(B.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.value).toBe(
    `${aText} ${rText}`,
  );
  expect(storedTexts()).toEqual(expect.arrayContaining([aText, rText]));
  B.done();
  w.close();
  quota.max = Infinity;
  const fresh = await window("Reload");
  const C = await page(fresh, id);
  expect(C.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.value).toBe(
    `${aText} ${rText}`,
  );
  // Joined and stored now, the rename's own copy goes: a later reload doesn't join it twice.
  expect(storedTexts()).toEqual([`${aText} ${rText}`]);
  expect(fresh.saver.retained()).toMatchObject({ locals: 1, localAlso: 0 });
  C.done();
});

// High 5: text in the Add link and rename dialogs is stored as it's typed, so a deletion and a reload lose none of it.
async function openDialog(w: Tab, id: string, which: "link" | "rename") {
  stubBrowser();
  const store = await import("./store");
  store.setUI({ sel: { kind: "task", id }, layers: [] });
  if (which === "link") w.actions.pick("link");
  else w.actions.renameTask(w.data.getModel().task(id)!);
  expect(store.getUI().layers.at(-1)).toMatchObject({ type: "menu" });
  // Drawn as the page draws its layers, so closing the dialog takes it away.
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { Layers } = await import("./layers/Layers");
  await act(async () => {
    root.render(createElement(Layers));
    await settle();
  });
  return {
    host,
    field: host.querySelector<HTMLInputElement | HTMLTextAreaElement>(".pop input, .pop textarea")!,
    open: () => host.querySelector(".pop") !== null,
    done: () => {
      act(() => root.unmount());
      host.remove();
      store.setUI({ layers: [], sel: null });
    },
  };
}

for (const which of ["link", "rename"] as const)
  it(`round 21, #5: the ${which} dialog's text survives the task's deletion and a reload`, async () => {
    const ws = resetServer();
    const id = ws.run({ kind: "createTask", task: card() }).taskId!;
    const w = await window("W");
    await w.data.act({ kind: "deleteTask", id });
    await w.sync();
    expect(await w.data.undo()).toBe(true);
    await w.sync();
    const d = await openDialog(w, id, which);
    const typed = which === "link" ? "https://example.com/r21" : "Renamed in the dialog";
    setValue(d.field, typed);
    expect(storedTexts()).toContain(typed);
    await act(async () => {
      expect(await w.data.redo()).toBe(true);
      await w.sync();
    });
    expect(ws.snapshot().tasks).toEqual([]);
    // The page goes with the dialog open.
    w.close();
    const f = await window("Reload");
    await f.data.untrash((await f.data.trashPage("Card")).items);
    await f.sync();
    const again = await openDialog(f, id, which);
    expect(again.field.value).toBe(typed);
    again.done();
    d.done();
  });

it("round 21, #5: a link whose write fails is offered again; one written lets its text go", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const w = await window("W");
  await w.sync();
  let d = await openDialog(w, id, "link");
  setValue(d.field, "https://example.com/offline");
  w.mode = "offline";
  await act(async () => {
    press(d.field, "Enter");
    await settle();
  });
  d.done();
  expect(ws.snapshot().tasks[0]!.link).toBe("");
  expect(storedTexts()).toContain("https://example.com/offline");
  await w.reconnect();
  d = await openDialog(w, id, "link");
  expect(d.field.value).toBe("https://example.com/offline");
  await act(async () => {
    press(d.field, "Enter");
    await settle();
    await w.sync();
  });
  d.done();
  expect(ws.snapshot().tasks[0]!.link).toBe("https://example.com/offline");
  expect(storedTexts()).not.toContain("https://example.com/offline");
});

it("round 21, #5: Esc lets a dialog's text go", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const w = await window("W");
  await w.sync();
  const d = await openDialog(w, id, "link");
  setValue(d.field, "https://example.com/never-mind");
  expect(storedTexts()).toContain("https://example.com/never-mind");
  press(d.field, "Escape");
  expect(d.open()).toBe(false);
  expect(storedTexts()).not.toContain("https://example.com/never-mind");
  expect(w.saver.retained().locals).toBe(0);
  d.done();
});

it("round 21, #5: the context menu's Add link card keeps its text as the dialog does", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const card1 = async (w: Tab) => {
    stubBrowser();
    const store = await import("./store");
    store.setUI({ sel: { kind: "task", id }, layers: [] });
    const { SubmenuCard } = await import("./layers/Submenu");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const nothing = () => undefined;
    await act(async () => {
      root.render(
        createElement(SubmenuCard, {
          picker: () => w.actions.pickMenu("link"),
          focus: true,
          anchor: () => null,
          onPlace: nothing,
          onEnter: nothing,
          onBack: nothing,
          onDone: nothing,
        }),
      );
      await settle();
    });
    return {
      // The newest card: a reload's old card stays drawn, as a page that unloads runs no cleanup.
      field: [...document.querySelectorAll<HTMLInputElement>(".ctx-card .ctx-q")].at(-1)!,
      done: () => {
        act(() => root.unmount());
        host.remove();
      },
    };
  };
  const w = await window("W");
  await w.sync();
  const c = await card1(w);
  setValue(c.field, "https://example.com/card");
  expect(storedTexts()).toContain("https://example.com/card");
  w.close();
  const f = await window("Reload");
  await f.sync();
  const again = await card1(f);
  expect(again.field.value).toBe("https://example.com/card");
  await act(async () => {
    press(again.field, "Enter");
    await settle();
    await f.sync();
  });
  expect(ws.snapshot().tasks[0]!.link).toBe("https://example.com/card");
  expect(storedTexts()).not.toContain("https://example.com/card");
  again.done();
  c.done();
});

// A held rename shares the rename slot with every subtask's editor: opening another one moves it to the add field
// rather than letting that editor drop or overwrite it.
it("round 21, #3: opening another subtask's rename keeps a held rename", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  ws.run({
    kind: "updateTask",
    id,
    patch: {
      checklist: [
        { text: "Original item", done: false },
        { text: "Second item", done: false },
      ],
    },
  });
  const a = await window("A", false);
  const sub = ws.snapshot().tasks[0]!.checklist[0]!.id!;
  a.saver.keepLocal(id, `subtask-edit-${sub}-a`, { text: MARK, opened: "Original item", sub });
  const b = await window("B", false);
  const B = await page(b, id);
  expect(B.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!.value).toBe(
    MARK,
  );
  // Item 0 shows the held rename; the only subtask text left is item 1's.
  act(() => B.host.querySelector<HTMLElement>(".subtask-text")!.click());
  await act(async () => {
    B.host.querySelector<HTMLTextAreaElement>(".tp-title")!.focus();
    await settle();
    await b.sync();
  });
  expect(ws.snapshot().tasks[0]!.checklist.map((i) => i.text)).toEqual([
    "Original item",
    "Second item",
  ]);
  expect(storedTexts()).toContain(MARK);
  expect(values(B.host)).toContain(MARK);
  B.done();
});

// A dialog shows what its slot holds, text that comes back after it opened included, so closing it drops only text
// the person saw.
it("round 21, #5: a link that fails after the dialog reopened shows up in it", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const w = await window("W");
  await w.sync();
  let d = await openDialog(w, id, "link");
  setValue(d.field, "https://example.com/late");
  w.mode = "holdRequest";
  press(d.field, "Enter");
  expect(d.open()).toBe(false);
  d.done();
  d = await openDialog(w, id, "link");
  expect(d.field.value).toBe("");
  // The server refuses the write when it gets there.
  const run = ws.run.bind(ws);
  ws.run = () => {
    throw new Error("Refused");
  };
  await act(async () => {
    w.mode = "online";
    await w.release();
    await settle();
  });
  ws.run = run;
  expect(ws.snapshot().tasks[0]!.link).toBe("");
  expect(d.field.value).toBe("https://example.com/late");
  expect(storedTexts()).toContain("https://example.com/late");
  d.done();
});

it("round 21, #5: a dialog closed by something else keeps its text; a tap outside lets it go", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const w = await window("W");
  await w.sync();
  let d = await openDialog(w, id, "link");
  setValue(d.field, "https://example.com/outside");
  // Closed by the page, not by the person (another layer's action, a notification's button).
  const store = await import("./store");
  act(() => void store.closeTop());
  expect(d.open()).toBe(false);
  expect(storedTexts()).toContain("https://example.com/outside");
  d.done();
  d = await openDialog(w, id, "link");
  expect(d.field.value).toBe("https://example.com/outside");
  // It holds back no Undo: storage keeps it through the task's removal either way.
  expect(w.saver.hasLocal(id, { fields: true })).toBe(false);
  // A tap outside is the person dismissing it, as Esc is.
  act(() => {
    d.host.querySelector(".scrim")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(d.open()).toBe(false);
  expect(storedTexts()).not.toContain("https://example.com/outside");
  d.done();
});

it("round 21, #5: the Add link card closed by a click elsewhere keeps its text", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const w = await window("W");
  await w.sync();
  stubBrowser();
  const store = await import("./store");
  store.setUI({ sel: { kind: "task", id }, layers: [] });
  const { SubmenuCard } = await import("./layers/Submenu");
  const nothing = () => undefined;
  const draw = () =>
    createElement(SubmenuCard, {
      picker: () => w.actions.pickMenu("link"),
      focus: true,
      anchor: () => null,
      onPlace: nothing,
      onEnter: nothing,
      onBack: nothing,
      onDone: nothing,
    });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(draw());
    await settle();
  });
  setValue(document.querySelector<HTMLInputElement>(".ctx-card .ctx-q")!, "https://example.com/c2");
  // The context menu goes (a click on a notification), taking the card with it.
  act(() => root.render(null));
  expect(storedTexts()).toContain("https://example.com/c2");
  await act(async () => {
    root.render(draw());
    await settle();
  });
  const field = document.querySelector<HTMLInputElement>(".ctx-card .ctx-q")!;
  expect(field.value).toBe("https://example.com/c2");
  press(field, "Escape");
  expect(storedTexts()).not.toContain("https://example.com/c2");
  act(() => root.unmount());
  host.remove();
});

// What a tab sent and never heard back about stays stored with the slot: a tab that closes meanwhile hands it to the
// next, which offers it again to send by hand, since it may or may not have landed.
for (const mode of ["holdRequest", "holdReply"] as const)
  it(`round 21, #1: a subtask add whose tab closed before the answer comes back in the next tab (${mode})`, async () => {
    const { ws, id } = withItem();
    const w = await window("W");
    const shown = await page(w, id);
    const add = shown.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!;
    setValue(add, MARK);
    w.mode = mode;
    press(add, "Enter");
    expect(add.value).toBe("");
    expect(storedTexts()).toContain(MARK);
    shown.done();
    w.close();
    const fresh = await window("Reload");
    const again = await page(fresh, id);
    expect(again.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.value).toBe(
      MARK,
    );
    // Held back (holdRequest) it never landed; answered but unheard (holdReply) it did, and the text shows beside it.
    expect(
      ws
        .snapshot()
        .tasks[0]!.checklist.map((i) => i.text)
        .includes(MARK),
    ).toBe(mode === "holdReply");
    again.done();
  });

// BBP-291 review round 1.

// #1: each subtask's rename has its own key, so leaving one subtask's editor can't drop another's failed rename.
it("review 1, #1: a failed rename of one subtask survives another subtask's untouched editor", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  ws.run({
    kind: "updateTask",
    id,
    patch: {
      checklist: [
        { text: "Alpha", done: false },
        { text: "Bravo", done: false },
      ],
    },
  });
  const w = await window("W");
  const shown = await page(w, id);
  const textOf = (t: string) =>
    [...shown.host.querySelectorAll<HTMLElement>(".subtask-text")].find(
      (e) => e.textContent === t,
    )!;
  act(() => textOf("Alpha").click());
  const alpha = shown.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!;
  setValue(alpha, "Alpha renamed");
  w.mode = "holdRequest";
  await act(async () => {
    press(alpha, "Enter");
    await settle();
  });
  act(() => textOf("Bravo").click());
  // Alpha's write is refused while Bravo's editor is open.
  const run = ws.run.bind(ws);
  ws.run = () => {
    throw new Error("Refused");
  };
  await act(async () => {
    w.mode = "online";
    await w.release();
    await settle();
  });
  ws.run = run;
  expect(storedTexts()).toContain("Alpha renamed");
  // Bravo's editor goes, untouched.
  await act(async () => {
    shown.host.querySelector<HTMLTextAreaElement>(".tp-title")!.focus();
    await settle();
  });
  expect(storedTexts()).toContain("Alpha renamed");
  shown.done();
  w.close();
  const fresh = await window("Reload");
  const again = await page(fresh, id);
  expect(values(again.host)).toContain("Alpha renamed");
  expect(ws.snapshot().tasks[0]!.checklist.map((i) => i.text)).toEqual(["Alpha", "Bravo"]);
  again.done();
});

// #2: an orphaned rename whose join couldn't be stored keeps its own key; a new rename of the same subtask can't take it.
it("review 1, #2: a new rename doesn't overwrite an orphan's only stored copy", async () => {
  const { ws, id } = withItem();
  const w = await window("W");
  const A = await page(w, id);
  const aText = "Add draft " + "a".repeat(120),
    rText = "Rename draft " + "r".repeat(120);
  setValue(A.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!, aText);
  act(() => A.host.querySelector<HTMLElement>(".subtask-text")!.click());
  setValue(A.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!, rText);
  A.done();
  // The peer replaces the subtask with a new one: the rename's subtask is gone.
  peerTo(ws, id, [{ text: "peer rename", done: false }]);
  await w.sync();
  quota.max = 250;
  const B = await page(w, id);
  expect(B.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.value).toBe(
    `${aText} ${rText}`,
  );
  // A short rename of the peer-renamed subtask, which storage can take.
  act(() => B.host.querySelector<HTMLElement>(".subtask-text")!.click());
  setValue(B.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!, "short");
  expect(storedTexts()).toEqual(expect.arrayContaining([aText, rText, "short"]));
  B.done();
  w.close();
  quota.max = Infinity;
  const fresh = await window("Reload");
  const C = await page(fresh, id);
  expect(values(C.host).join(" ")).toContain(rText);
  expect(values(C.host)).toContain("short");
  C.done();
});

// #3: text kept for a task deleted in another window, which this page can't open any more, is offered for Copy.
it("review 1, #3: dialog text for a task deleted elsewhere is offered for Copy after a reload", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const a = await window("A");
  await a.sync();
  const d = await openDialog(a, id, "link");
  setValue(d.field, "https://example.com/gone");
  // Deleted in another window, outright.
  ws.run({ kind: "deleteTask", id });
  a.close();
  const f = await window("Reload");
  await f.sync();
  await settle();
  const offer = f.toasts.find((x) => x[3] && String(x[0]).includes("deleted"))?.[3] as
    | { label: string; run(): void }
    | undefined;
  expect(offer?.label).toBe("Copy text");
  offer!.run();
  await settle();
  expect(f.copied.at(-1)).toBe("https://example.com/gone");
  expect(storedTexts()).not.toContain("https://example.com/gone");
  d.done();
});

// #4: the context menu's Add link card takes no typing while an Undo or Redo of its row is out, as the dialog doesn't.
it("review 1, #4: the Add link card is read-only while its row's Redo is out", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const w = await window("W");
  await w.data.act({ kind: "deleteTask", id });
  await w.sync();
  expect(await w.data.undo()).toBe(true);
  await w.sync();
  stubBrowser();
  const store = await import("./store");
  store.setUI({ sel: { kind: "task", id }, layers: [] });
  const { SubmenuCard } = await import("./layers/Submenu");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const nothing = () => undefined;
  await act(async () => {
    root.render(
      createElement(SubmenuCard, {
        picker: () => w.actions.pickMenu("link"),
        focus: true,
        anchor: () => null,
        onPlace: nothing,
        onEnter: nothing,
        onBack: nothing,
        onDone: nothing,
      }),
    );
    await settle();
  });
  const field = document.querySelector<HTMLInputElement>(".ctx-card .ctx-q")!;
  expect(field.readOnly).toBe(false);
  w.mode = "holdRequest";
  let p!: Promise<boolean>;
  await act(async () => {
    p = w.data.redo();
    await settle();
  });
  expect(field.readOnly).toBe(true);
  await act(async () => {
    w.mode = "online";
    await w.release();
    await p;
  });
  act(() => root.unmount());
  host.remove();
});

// BBP-291 review round 2.

// #1: a failed rename coming back opens on its subtask without taking the keyboard from the editor the person is in.
it("review 2, #1: a failed rename coming back doesn't take focus from another subtask's unfinished rename", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  ws.run({
    kind: "updateTask",
    id,
    patch: {
      checklist: [
        { text: "Alpha", done: false },
        { text: "Bravo", done: false },
      ],
    },
  });
  const w = await window("W");
  const shown = await page(w, id);
  const textOf = (t: string) =>
    [...shown.host.querySelectorAll<HTMLElement>(".subtask-text")].find(
      (e) => e.textContent === t,
    )!;
  act(() => textOf("Alpha").click());
  const alpha = shown.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!;
  setValue(alpha, "Alpha after failure");
  w.mode = "holdRequest";
  await act(async () => {
    press(alpha, "Enter");
    await settle();
  });
  act(() => textOf("Bravo").click());
  const bravo = shown.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!;
  setValue(bravo, "still typing Br");
  expect(document.activeElement).toBe(bravo);
  const run = ws.run.bind(ws);
  ws.run = () => {
    throw new Error("Refused");
  };
  await act(async () => {
    w.mode = "online";
    await w.release();
    await settle();
  });
  ws.run = run;
  // Alpha's text is back in its editor, and Bravo's editor still has the keyboard: nothing of Bravo's was submitted.
  expect(values(shown.host)).toEqual(
    expect.arrayContaining(["Alpha after failure", "still typing Br"]),
  );
  expect(document.activeElement).toBe(bravo);
  await act(async () => {
    await w.sync();
    await settle();
  });
  expect(ws.snapshot().tasks[0]!.checklist.map((i) => i.text)).toEqual(["Alpha", "Bravo"]);
  shown.done();
});

// #2: a rename lands on the subtask it was typed over, wherever a peer moved it, or nowhere: never on another subtask.
for (const mutation of [
  "append",
  "reorder",
  "delete-edited",
  "delete-before",
  "insert-before",
  "duplicate-swap",
] as const)
  for (const state of ["active", "held", "keyed-held", "held-by-id"] as const)
    for (const peer of ["current", "pre-id"] as const)
      it(`review 2, #2: a ${state} rename after a ${peer} peer's ${mutation} writes no other subtask`, async () => {
        const ws = resetServer(),
          id = ws.run({ kind: "createTask", task: card() }).taskId!;
        const duplicate = mutation === "duplicate-swap";
        // A current page writes subtasks by id; a page loaded before ids writes whole lists without them, refused on a
        // task with subtasks (round 4, #1).
        const ided = (x: { text: string; done: boolean }, n: string) =>
          peer === "current" ? { id: `s_${n}`, ...x } : x;
        const first = ided({ text: duplicate ? "Repeat" : "Alpha", done: false }, "first"),
          second = ided({ text: duplicate ? "Repeat" : "Bravo", done: duplicate }, "second"),
          third = ided({ text: "Charlie", done: false }, "third");
        let items: { id?: string; text: string; done: boolean }[] = [first, second, third];
        ws.run({ kind: "updateTask", id, patch: { checklist: items } });
        const before = ws.snapshot().tasks[0]!.checklist,
          secondId = before[1]!.id!;
        const w = await window("A");
        await w.sync();
        if (state === "held" || state === "keyed-held") {
          let h = 0x811c9dc5;
          for (const ch of second.text) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193);
          // Kept by a page before ids: by its place and text only, in the shared slot or the round-1 key. It names no
          // subtask, so it goes to the add field (round 4, #2).
          w.saver.keepLocal(
            id,
            state === "held" ? "subtask-edit" : `subtask-edit-1-${(h >>> 0).toString(36)}`,
            { text: MARK, at: 1, opened: second.text, held: true },
          );
        }
        if (state === "held-by-id")
          w.saver.keepLocal(id, `subtask-edit-${secondId}-kept`, {
            text: MARK,
            sub: secondId,
            opened: second.text,
            held: true,
          });
        const A = await page(w, id);
        const field = () => A.host.querySelector<HTMLTextAreaElement>("[data-subtask] textarea");
        if (state === "active") {
          act(() => A.host.querySelectorAll<HTMLElement>(".subtask-text")[1]!.click());
          setValue(field()!, MARK);
        }
        if (mutation === "append") items.push(ided({ text: "Delta", done: false }, "delta"));
        if (mutation === "reorder" || duplicate) items = [second, first, third];
        if (mutation === "delete-edited") items = [first, third];
        if (mutation === "delete-before") items = [second, third];
        if (mutation === "insert-before")
          items = [ided({ text: "Delta", done: false }, "delta"), ...items];
        if (peer === "current") peerTo(ws, id, items);
        else {
          expect(() => ws.run({ kind: "updateTask", id, patch: { checklist: items } })).toThrow(
            STALE_PAGE,
          );
          items = before;
        }
        const secondAt = items.findIndex((x) => (x.id ?? "") === secondId);
        await act(async () => {
          await w.sync();
          await settle();
        });
        if (duplicate && state !== "active" && field()) press(field()!, "Enter");
        await act(async () => {
          A.host.querySelector<HTMLTextAreaElement>(".tp-title")!.focus();
          await settle();
          await w.sync();
        });
        const after = ws.snapshot().tasks[0]!.checklist;
        // Every subtask but the one renamed is as the peer left it, and the renamed one is the subtask typed over.
        const changed = after.findIndex((v, i) => v.text !== items[i]!.text);
        if (changed !== -1) expect(changed).toBe(secondAt);
        expect(after.length).toBe(items.length);
        // The text is never lost: written to its subtask, or still kept and shown.
        if (changed === -1) {
          expect(storedTexts()).toContain(MARK);
          expect(values(A.host).join(" ")).toContain(MARK);
        }
        // A rename kept before ids is never put on a subtask: it waits in the add field.
        if (state === "held" || state === "keyed-held") {
          expect(changed).toBe(-1);
          expect(
            A.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.value,
          ).toContain(MARK);
        }
        A.done();
      });

// #3: a rename's key is made when its editor opens, so a later rename of a subtask that came back can't take the key
// that holds an orphaned rename's only stored copy.
it("review 2, #3: a new rename of a subtask that came back keeps the orphan's stored copy", async () => {
  const { ws, id } = withItem();
  const w = await window("W");
  const A = await page(w, id);
  const aText = "Add draft " + "a".repeat(120),
    rText = "Rename draft " + "r".repeat(120);
  setValue(A.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!, aText);
  act(() => A.host.querySelector<HTMLElement>(".subtask-text")!.click());
  setValue(A.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!, rText);
  A.done();
  // A peer removes the subtask; the page opens again where the joined add can't be stored.
  peerTo(ws, id, []);
  await w.sync();
  quota.max = 250;
  const B = await page(w, id);
  // The peer puts the subtask back as it was, and a short rename of it is typed.
  peerTo(ws, id, [{ text: "Original item", done: false }]);
  await act(async () => {
    await w.sync();
    await settle();
  });
  act(() => B.host.querySelector<HTMLElement>(".subtask-text")!.click());
  setValue(B.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!, "short");
  expect(storedTexts()).toEqual(expect.arrayContaining([aText, rText, "short"]));
  B.done();
  w.close();
  quota.max = Infinity;
  const fresh = await window("Reload");
  const C = await page(fresh, id);
  const shownText = values(C.host).join(" ");
  for (const text of [aText, rText, "short"]) expect(shownText).toContain(text);
  C.done();
});

/** Draws tab `w`'s toasts from the real store. */
async function drawToasts(w: Tab) {
  w.liveToasts = true;
  stubBrowser();
  const { Toasts } = await import("./Toasts");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(Toasts));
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

/** A task with an unfinished subtask and Add link text, deleted in another window; the page reloaded after. */
async function draftsOnDeleted(locks: boolean) {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const a = await window("A", locks);
  await a.sync();
  a.saver.keepLocal(id, "subtask", { text: "pending subtask" });
  const d = await openDialog(a, id, "link");
  setValue(d.field, "https://example.com/gone");
  ws.run({ kind: "deleteTask", id });
  d.done();
  a.close();
  const f = await window("Reload", locks);
  await f.sync();
  await settle();
  // The notices came as the page opened: shown now in the real store, as the page draws them.
  const shown = await drawToasts(f);
  const store = await import("./store");
  await act(async () => {
    // A copy: showing each adds it to `toasts` again.
    const said = f.toasts.slice();
    for (const a of said) store.toast(...(a as Parameters<typeof store.toast>));
    await settle();
  });
  return { f, shown };
}
const noticeOf = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll<HTMLElement>(".toast")].find(
    (t) => t.querySelector(".toast-about")?.textContent === text,
  );

// #4: each draft of a deleted task gets its own notice and its own Copy.
it("review 2, #4: two drafts on a task deleted elsewhere each get a notice with Copy", async () => {
  const { f, shown } = await draftsOnDeleted(true);
  const sub = noticeOf(shown.host, "pending subtask"),
    link = noticeOf(shown.host, "https://example.com/gone");
  expect(sub).toBeTruthy();
  expect(link).toBeTruthy();
  const copy = (n: HTMLElement) =>
    [...n.querySelectorAll("button")].find((b) => b.textContent === "Copy text")!;
  await act(async () => {
    copy(link!).click();
    await settle();
  });
  expect(f.copied.at(-1)).toBe("https://example.com/gone");
  expect(storedTexts()).not.toContain("https://example.com/gone");
  // The other draft's notice and its Copy are still there.
  const left = noticeOf(shown.host, "pending subtask")!;
  await act(async () => {
    copy(left).click();
    await settle();
  });
  expect(f.copied.at(-1)).toBe("pending subtask");
  expect(storedTexts()).not.toContain("pending subtask");
  shown.done();
});

// #5: without a clipboard (not a secure context) the notice shows the kept text, offering Dismiss and no Copy.
it("review 2, #5: without a clipboard the notice shows the kept text itself", async () => {
  const { shown } = await draftsOnDeleted(false);
  const link = noticeOf(shown.host, "https://example.com/gone")!;
  expect(link).toBeTruthy();
  const about = link.querySelector<HTMLElement>(".toast-about")!;
  expect(about.title).toBe("https://example.com/gone");
  const labels = [...link.querySelectorAll("button")].map((b) => b.textContent);
  expect(labels).toContain("Dismiss");
  expect(labels).not.toContain("Copy text");
  // A tap opens the whole text in place.
  act(() => about.click());
  expect(about.closest(".toast-stack")!.classList.contains("open")).toBe(true);
  shown.done();
});

// BBP-291 review round 3: every subtask write names its subtask by id, captured where the person picked it (a row, a
// menu, a picker, a selection, a drag), so another window's insert, delete or reorder can't send it to a sibling.

/** A task with subtasks `texts`, written whole by the server as a page from before ids would. */
function withList(texts: string[], done: boolean[] = []) {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  ws.run({
    kind: "updateTask",
    id,
    patch: { checklist: texts.map((text, i) => ({ text, done: !!done[i] })) },
  });
  const items = () => ws.snapshot().tasks[0]!.checklist;
  /** Another window's change: the subtasks it leaves, by the text each has now. */
  const peer = (texts: string[]) =>
    peerTo(
      ws,
      id,
      texts.map((t) => items().find((x) => x.text === t)!),
    );
  return { ws, id, items, peer };
}

it("review 3, #1: a rename open on a subtask a peer deletes never reaches its same-title sibling", async () => {
  const { ws, id, items } = withList(["Same", "Same", "Charlie"], [false, true]);
  const w = await window("W");
  const shown = await page(w, id);
  act(() => shown.host.querySelectorAll<HTMLElement>(".subtask-text")[1]!.click());
  const field = shown.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!;
  setValue(field, "Edited completed one");
  // The peer deletes the completed one.
  const [open, , charlie] = items();
  peerTo(ws, id, [open!, charlie!]);
  await act(async () => {
    await w.sync();
    await settle();
  });
  // No editor opens on the open sibling; the text waits in the add field.
  expect(shown.host.querySelector("[data-subtask] .subtask-field")).toBeNull();
  expect(shown.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!.value).toBe(
    "Edited completed one",
  );
  await act(async () => {
    shown.host.querySelector<HTMLTextAreaElement>(".tp-title")!.focus();
    await settle();
    await w.sync();
  });
  expect(items().map((x) => x.text)).toEqual(["Same", "Charlie"]);
  shown.done();
});

it("review 3, #1: a rename already sent for a subtask a peer deleted is refused, and its text kept", async () => {
  const { ws, id, items } = withList(["Same", "Same"], [false, true]);
  const w = await window("W");
  const shown = await page(w, id);
  act(() => shown.host.querySelectorAll<HTMLElement>(".subtask-text")[0]!.click());
  const field = shown.host.querySelector<HTMLTextAreaElement>("[data-subtask] .subtask-field")!;
  setValue(field, "Renamed open one");
  w.mode = "holdRequest";
  press(field, "Enter");
  peerTo(ws, id, [items()[1]!]);
  await act(async () => {
    w.mode = "online";
    await w.release();
    await settle();
    await w.sync();
    await settle();
  });
  expect(items()).toEqual([expect.objectContaining({ text: "Same", done: true })]);
  expect(storedTexts()).toContain("Renamed open one");
  expect(values(shown.host).join(" ")).toContain("Renamed open one");
  shown.done();
});

it("review 3, #2: a confirmed bulk delete removes the picked subtasks after a peer's insert", async () => {
  const { id, items, ws } = withList(["Alpha", "Bravo", "Charlie"]);
  const w = await window("W");
  await w.sync();
  const store = await import("./store");
  const { subKey } = await import("../../shared/selection");
  const [, bravo, charlie] = items();
  store.setUI({ picked: [subKey(id, bravo!.id), subKey(id, charlie!.id)], pickAnchor: null });
  w.actions.delSel();
  const confirm = store.getUI().layers.at(-1) as {
    spec: { items: (q: string) => { run(): void }[] };
  };
  // A peer inserts Delta first while the confirmation is open.
  peerTo(ws, id, [{ text: "Delta", done: false }, ...items()]);
  await w.sync();
  confirm.spec.items("")[0]!.run();
  await settle();
  await w.sync();
  expect(items().map((x) => x.text)).toEqual(["Delta", "Alpha"]);
});

it("review 3, #2: bulk Done after a peer's delete ticks exactly the picked subtasks", async () => {
  const { id, items, peer } = withList(["Alpha", "Bravo", "Charlie"]);
  const w = await window("W");
  await w.sync();
  const store = await import("./store");
  const { subKey } = await import("../../shared/selection");
  const [, bravo, charlie] = items();
  store.setUI({ picked: [subKey(id, bravo!.id), subKey(id, charlie!.id)], pickAnchor: null });
  peer(["Bravo", "Charlie"]);
  await w.sync();
  w.actions.toggleDone();
  await settle();
  await w.sync();
  expect(items().map((x) => `${x.text}${x.done ? "✓" : ""}`)).toEqual(["Bravo✓", "Charlie✓"]);
});

it("review 3, #3: an open date picker sets the date of its own subtask after a peer's delete", async () => {
  const { id, items, peer } = withList(["A", "B", "C"]);
  const w = await window("W");
  const p = await page(w, id);
  act(() => p.host.querySelectorAll<HTMLButtonElement>(".subtask-date")[1]!.click());
  await act(async () => {
    peer(["B", "C"]);
    await w.sync();
    await settle();
  });
  act(() => document.querySelector<HTMLButtonElement>(".dp-quick button")!.click());
  await act(async () => {
    await settle();
    await w.sync();
  });
  expect(
    items()
      .filter((x) => x.date)
      .map((x) => x.text),
  ).toEqual(["B"]);
  p.done();
});

it("review 3, #3: a Status submenu opened after a peer's delete sets its own subtask", async () => {
  const { id, items, peer } = withList(["A", "B", "C"]);
  const w = await window("W");
  await w.sync();
  const { subtaskMenu } = await import("./Detail");
  const t = w.data.getModel().task(id)!;
  const outer = subtaskMenu(t, t.checklist[1]!, () => undefined);
  peer(["B", "C"]);
  await w.sync();
  const status = outer.items("").find((x) => x.label === "Status")!.submenu!();
  if (!status || !("items" in status)) throw new Error("no Status submenu");
  status
    .items("")
    .find((x) => x.label === "Blocked")!
    .run();
  await settle();
  await w.sync();
  expect(
    items()
      .filter((x) => x.status === "blocked")
      .map((x) => x.text),
  ).toEqual(["B"]);
});

it("review 3, #4: a drag moves the subtask it started on after a peer's delete", async () => {
  const { id, items, peer } = withList(["Alpha", "Bravo", "Charlie"]);
  const w = await window("W");
  const p = await page(w, id);
  const row = (text: string) =>
    [...p.host.querySelectorAll<HTMLElement>("[data-subtask]")].find((r) =>
      r.textContent?.includes(text),
    )!;
  const drag = (type: string, el: HTMLElement, y: number) =>
    act(() => {
      const e = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
      Object.assign(e, {
        clientY: y,
        dataTransfer: { setData() {}, effectAllowed: "", dropEffect: "" },
      });
      el.dispatchEvent(e);
    });
  drag("dragstart", row("Bravo"), 0);
  await act(async () => {
    peer(["Bravo", "Charlie"]);
    await w.sync();
    await settle();
  });
  // Dropped onto its own upper half: above itself, which moves nothing.
  drag("dragover", row("Bravo"), -1);
  drag("drop", row("Bravo"), -1);
  await act(async () => {
    await settle();
    await w.sync();
  });
  expect(items().map((x) => x.text)).toEqual(["Bravo", "Charlie"]);
  // Dropped below Charlie, it goes to the end.
  drag("dragstart", row("Bravo"), 0);
  drag("dragover", row("Charlie"), 1);
  drag("drop", row("Charlie"), 1);
  await act(async () => {
    await settle();
    await w.sync();
  });
  expect(items().map((x) => x.text)).toEqual(["Charlie", "Bravo"]);
  p.done();
});

// Found re-running round 21's repro 4 for review 3: adopting a closed tab's kept text moves storage keys, so reading
// them by index skipped the next one, which then stayed hidden behind this tab's own text.
it("review 3: a tab takes over every kept text a closed tab left, however many", async () => {
  const ws = resetServer();
  const id = ws.run({ kind: "createTask", task: card() }).taskId!;
  const a = await window("A");
  const slots = ["subtask", "subtask-edit", "link", "rename", "subtask-edit-a", "subtask-edit-b"];
  for (const slot of slots) a.saver.keepLocal(id, slot, { text: `kept ${slot}`, dialog: true });
  a.close();
  // Each pass, as the page starts and at its first read, takes them all: a later one comes only after the page may
  // have moved one into a slot of its own.
  const b = await window("B");
  await settle();
  for (const slot of slots) expect(b.saver.localOf(id, slot)?.text).toBe(`kept ${slot}`);
  b.close();
});

it("review 3: an untouched rename editor sends nothing when a peer renamed its subtask meanwhile", async () => {
  const { id, items, ws } = withList(["Alpha", "Bravo"]);
  const w = await window("W");
  const shown = await page(w, id);
  act(() => shown.host.querySelectorAll<HTMLElement>(".subtask-text")[1]!.click());
  const [alpha, bravo] = items();
  ws.run({
    kind: "updateTask",
    id,
    patch: { subtasks: [{ id: bravo!.id!, set: { text: "Peer's Bravo" } }] },
  });
  await act(async () => {
    await w.sync();
    await settle();
  });
  await act(async () => {
    shown.host.querySelector<HTMLTextAreaElement>(".tp-title")!.focus();
    await settle();
    await w.sync();
  });
  expect(items().map((x) => x.text)).toEqual([alpha!.text, "Peer's Bravo"]);
  shown.done();
});

it("review 3: a subtask owner picked after a peer's delete goes to the picked subtask", async () => {
  const { id, items, peer } = withList(["A", "B", "C"]);
  const w = await window("W");
  await w.sync();
  const integ = await import("./integrationsData");
  const person = { id: "owner-verify", name: "Fixture owner" };
  vi.spyOn(integ, "getIntegrationsSource").mockReturnValue({
    owners: async () => [person],
  } as never);
  await w.actions.loadOwners();
  const spec = w.actions.subtaskOwnerMenu(id, items()[1]!.id)!;
  if (!("items" in spec)) throw new Error("no picker");
  peer(["B", "C"]);
  await w.sync();
  spec.items(person.name)[0]!.run();
  await settle();
  await w.sync();
  expect(
    items()
      .filter((x) => x.owner)
      .map((x) => x.text),
  ).toEqual(["B"]);
  expect(await w.data.undo()).toBe(true);
  await w.sync();
  expect(items().some((x) => x.owner)).toBe(false);
});

it("review 3, #4: a list-view drag moves the subtask it started on after a peer's delete", async () => {
  const { id, items, peer } = withList(["Alpha", "Bravo", "Charlie"]);
  const w = await window("W");
  await w.sync();
  stubBrowser();
  const { SubRow } = await import("./TasksView");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function Live() {
    const task = w.data.useModel().task(id)!;
    return createElement(
      "div",
      null,
      task.checklist.map((it, i) =>
        createElement(SubRow, {
          key: it.id,
          t: task,
          i,
          last: i === task.checklist.length - 1,
          picked: false,
          D: { prio: false, id: false } as never,
          today: "2026-12-03",
        }),
      ),
    );
  }
  await act(async () => {
    root.render(createElement(Live));
    await settle();
  });
  const row = (text: string) =>
    [...host.querySelectorAll<HTMLElement>(".subrow")].find((r) => r.textContent?.includes(text))!;
  const drag = (type: string, el: HTMLElement, y: number) =>
    act(() => {
      const e = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
      Object.assign(e, { clientY: y, dataTransfer: { setData() {}, effectAllowed: "" } });
      el.dispatchEvent(e);
    });
  drag("dragstart", row("Bravo"), 0);
  await act(async () => {
    peer(["Bravo", "Charlie"]);
    await w.sync();
    await settle();
  });
  drag("dragover", row("Charlie"), 1);
  drag("drop", row("Charlie"), 1);
  await act(async () => {
    await settle();
    await w.sync();
  });
  expect(items().map((x) => x.text)).toEqual(["Charlie", "Bravo"]);
  act(() => root.unmount());
  host.remove();
});

it("round 4, #2: a rename kept before ids, for a completed twin a peer deleted, waits in Add and renames nothing", async () => {
  const { id, items, peer } = withList(["Repeat", "Repeat", "Charlie"], [false, true]);
  // A tab from before ids kept a rename of the completed second "Repeat": its place, text and fields, no id.
  const old = await window("Old", false);
  old.saver.keepLocal(id, "subtask-edit", {
    text: "Unfinished rename",
    at: 1,
    opened: "Repeat",
    item: { text: "Repeat", done: true },
    held: true,
  } as never);
  // Another window deletes the completed one; then this page opens and takes over the kept text.
  peer(["Repeat", "Charlie"]);
  const [open] = items();
  const w = await window("W", false);
  const shown = await page(w, id);
  expect(shown.host.querySelector("[data-subtask] .subtask-field")).toBeNull();
  const add = shown.host.querySelector<HTMLTextAreaElement>(".subtask-add textarea")!;
  expect(add.value).toBe("Unfinished rename");
  // Enter there adds it as a new subtask: the open sibling keeps its text.
  press(add, "Enter");
  await act(async () => {
    await settle();
    await w.sync();
  });
  expect(items().map((x) => x.text)).toEqual(["Repeat", "Charlie", "Unfinished rename"]);
  expect(items()[0]!.id).toBe(open!.id);
  shown.done();
});

it("round 4, #5: bulk Status names every subtask picked when it opened; one a peer deleted refuses the change", async () => {
  const { id, items, peer, ws } = withList(["Alpha", "Bravo", "Charlie"]);
  const w = await window("W");
  await w.sync();
  const store = await import("./store");
  const { subKey } = await import("../../shared/selection");
  const [alpha, bravo] = items();
  store.setUI({ picked: [subKey(id, alpha!.id), subKey(id, bravo!.id)], pickAnchor: null });
  w.actions.pick("status");
  const menu = store.getUI().layers.at(-1) as {
    spec: { ctx: string; items: (q: string) => { label: string; run(): void }[] };
  };
  expect(menu.spec.ctx).toBe("2 subtasks");
  // Another window deletes Alpha while the menu is open.
  peer(["Bravo", "Charlie"]);
  await w.sync();
  w.liveToasts = true;
  const sent: unknown[] = [];
  const batch = ws.batch;
  ws.batch = (ops, wid) => (sent.push(...ops), batch(ops, wid));
  menu.spec
    .items("")
    .find((o) => o.label === "Blocked")!
    .run();
  await act(async () => {
    await settle();
    await w.sync();
  });
  // Both picked subtasks were named; the server refused the whole change, so Bravo isn't set alone.
  expect(JSON.stringify(sent)).toContain(alpha!.id!);
  expect(JSON.stringify(sent)).toContain(bravo!.id!);
  expect(items().map((x) => x.status ?? null)).toEqual([null, null]);
  expect(w.said().some((x) => x.includes("changed in another window"))).toBe(true);
  // The toast that said "2 subtasks → Blocked" as it was sent is closed: nothing was set.
  const doneToast = store.getUI().toasts.find((t) => typeof t.msg !== "string");
  expect(doneToast).toBeDefined();
  expect(w.notesClosed).toContain(doneToast!.id);
  ws.batch = batch;
});
