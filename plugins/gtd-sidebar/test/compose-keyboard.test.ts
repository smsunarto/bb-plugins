import assert from "node:assert/strict";
import { afterEach, beforeEach, it, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import {
  cancelComposeKeyboardHandoff,
  focusComposeEditorWithKeyboard,
} from "../lib/compose-keyboard";

installDom();

let drawer: HTMLElement;
let editor: HTMLElement;
let insertText: ReturnType<typeof vi.fn>;

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  drawer = document.createElement("main");
  drawer.setAttribute("data-sidebar", "inset");
  drawer.setAttribute("data-sidebar-shelf", "open");
  drawer.innerHTML = `
    <div id="root-compose-main-panel">
      <div data-promptbox><div contenteditable="true" tabindex="0"></div></div>
    </div>`;
  document.body.append(drawer);
  editor = drawer.querySelector<HTMLElement>('[contenteditable="true"]')!;
  insertText = vi.fn(() => assert.equal(document.activeElement, editor));
  Object.defineProperty(document, "execCommand", { configurable: true, value: insertText });
});

afterEach(() => {
  cancelComposeKeyboardHandoff(document);
  drawer.remove();
  Reflect.deleteProperty(document, "execCommand");
  vi.useRealTimers();
});

it("wakes on editor mount without probing a closed, idle drawer", async () => {
  const prompt = editor.parentElement!;
  editor.remove();
  drawer.setAttribute("data-sidebar-shelf", "closed");
  const query = vi.fn(drawer.querySelector.bind(drawer));
  drawer.querySelector = query;

  focusComposeEditorWithKeyboard(document);
  const proxy = document.querySelector<HTMLTextAreaElement>("[data-gtd-keyboard-proxy]")!;
  proxy.value = "Delayed draft";
  await advance(350);
  assert.equal(document.activeElement, proxy);
  assert.equal(query.mock.calls.length, 1);

  prompt.append(editor);
  await advance(100);
  assert.equal(proxy.isConnected, false);
  assert.deepEqual(insertText.mock.calls, [["insertText", false, "Delayed draft"]]);
});
