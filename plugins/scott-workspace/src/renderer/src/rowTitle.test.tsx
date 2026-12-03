// @vitest-environment jsdom
// A list or board row's title and its inline rename, drawn in real tabs (testing/windows.ts). The row shows the title
// this tab typed while that save waits or failed, with Retry beside it once it failed (BBP-250 finding 9); the inline
// rename stores every keystroke, so a row removed under it keeps the text (round 1, finding 4), and saves over the
// version it opened on, never over text that merely reads the same (round 1, finding 1).
import { act, createElement, type FunctionComponent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t as tr } from "../../shared/i18n";
import type { Task } from "../../shared/types";
import {
  pause,
  resetServer,
  serverHas,
  serverText,
  settle,
  storedTexts,
  window,
  type Win,
} from "./testing/windows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Each tab draws the real TasksView, whose first import transforms a large module graph in jsdom: seconds on a busy
// machine (the pre-push hook runs every plugin's suite at once), more than the default 5 s.
vi.setConfig({ testTimeout: 30_000 });
type Views = typeof import("./TasksView");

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
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  task = resetServer().run({ kind: "createTask", task: newTask }).taskId!;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

/** Opens a tab and the row components bound to it (the tab's own saver and data). */
async function tab(name: string): Promise<[Win, Views]> {
  const w = await window(name);
  return [w, await import("./TasksView")];
}
/** The task as the tab's page holds it. */
const held = (w: Win, id = task) => w.data.getModel().task(id) as Task;
const draw = (el: FunctionComponent<{ t: Task }>, t: Task) =>
  act(() => root.render(createElement(el, { t })));
/** Types into the drawn input as a person does. */
const typeInto = (input: HTMLInputElement, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const key = (input: HTMLInputElement, k: string) =>
  act(() => void input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));

it("shows the typed title while its save waits, and the task's otherwise", async () => {
  const [a, { RowTitle }] = await tab("A");
  a.mode = "holdRequest";
  a.type(task, "title", "Renamed offline");
  await pause();
  draw(RowTitle, held(a));
  expect(host.textContent).toBe("Renamed offline");
  await a.release();
  await a.sync();
  draw(RowTitle, held(a));
  expect(host.textContent).toBe("Renamed offline");
  expect(a.saver.draftOf(task, "title")).toBeUndefined();
});

it("marks a failed save with Retry beside the title, outside the text that truncates", async () => {
  const [a, { RowTitle, TitleRetry }] = await tab("A");
  a.mode = "offline";
  a.type(task, "title", "Renamed offline");
  await pause();
  draw(RowTitle, held(a));
  expect(host.querySelector("button")).toBeNull();
  draw(TitleRetry, held(a));
  const retry = host.querySelector("button")!;
  expect(retry.textContent).toBe("Retry");
  expect(retry.getAttribute("aria-label")).toContain("Server unreachable");
  a.mode = "online";
  act(() => retry.click());
  await pause();
  expect(serverText(task).title).toBe("Renamed offline");
});

it("doesn't show a draft waiting for Keep mine or Use theirs as the task's title", async () => {
  const [a, { RowTitle }] = await tab("A");
  const b = await window("B");
  const seen = a.seen(task, "title");
  b.type(task, "title", "from B");
  await pause();
  a.type(task, "title", "Another tab's text", seen);
  await pause();
  expect(a.saver.draftOf(task, "title")?.conflict).toBe(true);
  draw(RowTitle, held(a));
  expect(host.textContent).toBe("from B");
});

it("opens the inline rename on the typed title", async () => {
  const [a, { TitleEdit }] = await tab("A");
  a.mode = "offline";
  a.type(task, "title", "Renamed offline");
  await pause();
  draw(TitleEdit, held(a));
  expect(host.querySelector("input")!.value).toBe("Renamed offline");
});

it("round 1, finding 4: keeps the inline rename's text when another tab's undo removes its row, and offers it", async () => {
  const a = await window("A");
  const made = await a.data.act({ kind: "createTask", task: { ...newTask, title: "Made in A" } });
  const id = made!.taskId!;
  const [b, { TitleEdit }] = await tab("B");
  draw(TitleEdit, held(b, id));
  const input = host.querySelector("input")!;
  typeInto(input, "typed before delete");
  expect(input.value).toBe("typed before delete");
  // Stored as it's typed, before anything can remove the row.
  expect(storedTexts()).toContain("typed before delete");
  await a.data.undo();
  expect(serverHas(id)).toBe(false);
  await b.sync();
  act(() => root.render(null)); // B's list drops the row, and its editor with it
  await pause();
  await b.sync();
  expect(b.said()).toContain(tr("tasks.save.gone"));
  expect(storedTexts()).toContain("typed before delete");
  const [, , , copy] = b.toasts.find((x) => x[0] === tr("tasks.save.gone")) as [
    string,
    boolean,
    string,
    { run: () => void },
  ];
  copy.run();
  await settle();
  expect(b.copied).toEqual(["typed before delete"]);
});

it("round 1, finding 1: an inline rename saves over the version it opened on, not over text that reads the same", async () => {
  const [a, { TitleEdit }] = await tab("A");
  const b = await window("B");
  draw(TitleEdit, held(a));
  const input = host.querySelector("input")!;
  // B changes the title and changes it back while A's editor is open: the same text at a newer version.
  b.type(task, "title", "Other");
  await pause();
  b.type(task, "title", "Base");
  await pause();
  await a.sync();
  typeInto(input, "mine");
  key(input, "Enter");
  await pause();
  expect(serverText(task).title).toBe("Base");
  expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "mine", conflict: true });
});

it("Esc leaves the title as it was and the inline rename keeps nothing", async () => {
  const [a, { TitleEdit }] = await tab("A");
  draw(TitleEdit, held(a));
  const input = host.querySelector("input")!;
  typeInto(input, "never mind");
  expect(a.saver.draftOf(task, "title")?.notes).toBe("never mind");
  key(input, "Escape");
  await pause();
  expect(a.saver.draftOf(task, "title")).toBeUndefined();
  expect(storedTexts()).toEqual([]);
  expect(serverText(task).title).toBe("Base");
});

it("Esc over a failed save puts back the typed title it opened on", async () => {
  const [a, { TitleEdit }] = await tab("A");
  a.mode = "offline";
  a.type(task, "title", "Renamed offline");
  await pause();
  draw(TitleEdit, held(a));
  const input = host.querySelector("input")!;
  typeInto(input, "Renamed offline, then changed");
  key(input, "Escape");
  expect(a.saver.draftOf(task, "title")?.notes).toBe("Renamed offline");
});

it("round 1, finding 9: a field's draft redraws only what shows that field", async () => {
  const a = await window("A");
  const other = (await a.data.act({ kind: "createTask", task: { ...newTask, title: "Other" } }))!
    .taskId!;
  const picked = { mine: 0, other: 0 };
  const Shows = ({ id, as }: { id: string; as: keyof typeof picked }) => {
    a.saver.useDraft(id, "title", (d) => (picked[as]++, d?.notes));
    return null;
  };
  act(() =>
    root.render([
      createElement(Shows, { key: "mine", id: task, as: "mine" }),
      createElement(Shows, { key: "other", id: other, as: "other" }),
    ]),
  );
  const before = { ...picked };
  a.mode = "offline";
  for (const text of ["T", "Ty", "Typ", "Type", "Typed"]) a.type(task, "title", text);
  await pause();
  expect(picked.mine).toBeGreaterThan(before.mine);
  expect(picked.other).toBe(before.other);
});

it.each(["list", "board"] as const)(
  "round 1, finding 7: the %s puts a failed rename's Retry beside the title, outside the part that truncates",
  async (layout) => {
    const [a, { TasksView }] = await tab("A");
    const { setUI } = await import("./store");
    a.mode = "offline";
    a.type(task, "title", `Renamed offline ${"long ".repeat(30)}`);
    await pause();
    act(() => setUI({ layout }));
    act(() => root.render(createElement(TasksView)));
    const retry = host.querySelector<HTMLButtonElement>(".ti-retry");
    expect(retry?.textContent).toBe("Retry");
    // Not inside the title's text (the list's `.ti`, the board's title span), which ellipsizes or wraps.
    expect(retry!.closest(".ti")).toBeNull();
    expect(retry!.parentElement!.matches(layout === "list" ? ".tcell" : ".card-title")).toBe(true);
  },
);

it("round 2, finding 6: a blank inline rename left when its row unmounts keeps the title, and stays a draft", async () => {
  const [a, { TitleEdit }] = await tab("A");
  draw(TitleEdit, held(a));
  typeInto(host.querySelector("input")!, "");
  act(() => root.render(null));
  await pause();
  await a.sync();
  expect(serverText(task).title).toBe("Base");
  expect(a.saver.draftOf(task, "title")).toMatchObject({ notes: "", invalid: true });
});

it("round 2, finding 6: an inline rename saved when its row unmounts is trimmed and undoable", async () => {
  const [a, { TitleEdit }] = await tab("A");
  draw(TitleEdit, held(a));
  typeInto(host.querySelector("input")!, "  New title  ");
  act(() => root.render(null));
  await pause();
  await a.sync();
  expect(serverText(task).title).toBe("New title");
  expect(await a.data.undo()).toBe(true);
  await pause();
  expect(serverText(task).title).toBe("Base");
});
