import { afterEach, describe, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { bbToast, type BbToast } from "@bb-plugins/testing/bb-toast";
import { createElement, type ReactElement } from "react";
import { mountToastTags } from "../app/toast-tags.ts";

installDom();
// React picks its DOM support at import, so the DOM comes first.
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

const SNOOZE: BbToast = { title: "Snoozed until tomorrow, 9:00 AM", actions: ["Undo"] };
const FAILED: BbToast = { title: "Could not snooze", icon: "AlertCircle", actions: ["Retry"] };
const ARCHIVED: BbToast = { title: "Thread archived", description: "A thread", actions: ["Undo"] };

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Draws a toast with React, then runs the script; `update` re-renders it in place. */
async function show(shape: BbToast) {
  const list = document.body.appendChild(document.createElement("ol"));
  const root = createRoot(list);
  const update = (next: BbToast) => {
    flushSync(() => root.render(bbToast(createElement as never, next) as ReactElement));
    return settle();
  };
  await update(shape);
  const dispose = mountToastTags({ signal: new AbortController().signal });
  cleanup.push(
    dispose,
    () => root.unmount(),
    () => list.remove(),
  );
  return { toast: list.querySelector("li")!, list, update, dispose };
}

/** Every tag on the toast and inside it, such as `toast-row=plain`. */
const tags = (toast: Element) =>
  [toast, ...toast.querySelectorAll("*")].flatMap((element) =>
    [...element.attributes]
      .filter(({ name }) => name.startsWith("data-monokai-"))
      .map(({ name, value }) => `${name.slice(13)}=${value}`),
  );
const parts = "row icon flat flat flat title flat flat action dismiss".split(" ");
const row = (kind: string) => [`toast-row=${kind}`, ...parts.map((part) => `toast-part=${part}`)];
const archived = ["archive-toast=", "archive-description="];

describe("the tags", () => {
  test("follow a toast React updates in place, until it leaves", async () => {
    const { toast, list, update, dispose } = await show(SNOOZE);
    const steps: [BbToast, string[]][] = [
      [FAILED, row("tone")],
      [ARCHIVED, archived],
      [{ ...FAILED, description: "The host is offline" }, []],
      [SNOOZE, row("plain")],
    ];
    for (const [next, expected] of steps) {
      await update(next);
      expect(tags(toast)).toEqual(expected);
    }
    toast.remove();
    await settle();
    expect(tags(toast)).toEqual([]);
    list.append(toast);
    await settle();
    expect(tags(toast)).toEqual(row("plain"));
    dispose();
    await update(FAILED);
    expect(tags(toast)).toEqual([]);
  });
});

// The bb on this machine, <bb-app>/host-daemon/dist/bb; CI has none.
