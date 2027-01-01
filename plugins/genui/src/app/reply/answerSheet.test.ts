// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { AnswerSheet, sheetFor, type SheetEntry } from "./answerSheet";

/** Vitest's jsdom environment exposes the JSDOM instance; only its window is used here. */
declare const jsdom: { window: Window & typeof globalThis };

const KEY = "bb.genui.sheet:thr_windows";

function entry(block: string, text: string): Omit<SheetEntry, "seq"> {
  return {
    block,
    question: "q",
    message: "m",
    reply: 0,
    fence: 0,
    position: 0,
    text,
    selection: text,
  };
}

beforeEach(() => {
  // Node 25+ has its own global localStorage (undefined without --localstorage-file), which hides jsdom's.
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

it("observes attachment and submission without reading or persisting unrelated drafts", () => {
  const writes = vi.spyOn(jsdom.window.Storage.prototype, "setItem");
  const read = vi.fn(() => ({ text: "ordinary message", mentions: [], attachments: [] }));
  const composer = {
    get draft() {
      return read();
    },
    isSubmitting: false,
  } as unknown as PluginComposerApi;
  const sheet = new AnswerSheet(KEY);
  try {
    const detach = sheet.attach(composer);
    expect(sheet.snapshot("question").composer).toBe(true);
    for (let i = 0; i < 100; i++) sheet.observe(composer);
    sheet.submitted();
    detach();
    expect(sheet.snapshot("question").composer).toBe(false);
    expect(writes).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  } finally {
    writes.mockRestore();
  }
});

it("releases inactive empty sheets but protects subscribers and unpersisted answers", () => {
  const empty = sheetFor("thr_idle");
  empty.subscribe(() => {})();
  const visible = sheetFor("thr_reading");
  const stop = visible.subscribe(() => {});
  const staged = sheetFor("thr_staged");
  const writes = vi.spyOn(jsdom.window.Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  try {
    staged.stage(entry("a", "Choice"));
    const sent = sheetFor("thr_sent");
    sent.subscribe(() => {})();
    sent.markSent("b", "q", "Done");
    const pending = sheetFor("thr_pending");
    for (let i = 0; i < 150; i++) sheetFor("thr_empty" + i).subscribe(() => {})();
    expect(sheetFor("thr_idle")).not.toBe(empty);
    expect(sheetFor("thr_reading")).toBe(visible);
    expect(sheetFor("thr_pending")).toBe(pending);
    expect(sheetFor("thr_staged").snapshot("a").staged.get("q")?.text).toBe("Choice");
    expect(sheetFor("thr_sent").snapshot("b").sent?.[0]?.text).toBe("Done");
  } finally {
    writes.mockRestore();
    stop();
  }
});

describe("two windows on one thread", () => {
  it("never answer each other's writes: no write follows another window's, the last writer wins", () => {
    const one = new AnswerSheet(KEY);
    const two = new AnswerSheet(KEY);
    const setItem = vi.spyOn(jsdom.window.Storage.prototype, "setItem");
    one.stage(entry("a", "Pro"));
    expect(setItem).toHaveBeenCalledTimes(1);
    // What the browser does for every other window when one writes the key.
    window.dispatchEvent(
      new StorageEvent("storage", { key: KEY, newValue: localStorage.getItem(KEY) }),
    );
    expect(setItem).toHaveBeenCalledTimes(1);
    expect([...two.snapshot("a").staged.keys()]).toEqual([]);
    two.stage(entry("b", "Basic"));
    window.dispatchEvent(
      new StorageEvent("storage", { key: KEY, newValue: localStorage.getItem(KEY) }),
    );
    expect(setItem).toHaveBeenCalledTimes(2);
    // A fresh page reads the last write.
    const fresh = new AnswerSheet(KEY);
    expect([...fresh.snapshot("a").staged.keys()]).toEqual([]);
    expect([...fresh.snapshot("b").staged.values()].map((item) => item.text)).toEqual(["Basic"]);
    setItem.mockRestore();
  });
});
