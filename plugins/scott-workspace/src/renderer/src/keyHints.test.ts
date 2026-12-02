// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/keyHints.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { acceleratorKeys, pcChord, pcText } from "./keyHints";

describe("shortcut hints on Windows and Linux", () => {
  it("write each Mac key cap the PC way, modifiers first in Ctrl, Alt, Shift order", () => {
    expect(["⌘", "⇧", "⌥", "⌃", "⌫", "esc", "D"].map(pcChord)).toEqual([
      "Ctrl",
      "Shift",
      "Alt",
      "Ctrl",
      "Backspace",
      "esc",
      "D",
    ]);
    expect(pcChord("⇧⌘M")).toBe("Ctrl+Shift+M");
    expect(pcChord("⌘⇧S")).toBe("Ctrl+Shift+S");
    expect(pcChord("⇧3")).toBe("Shift+3");
  });

  it("rewrite the chords inside a tooltip and leave the rest alone", () => {
    expect(pcText("Search  ⌘K")).toBe("Search  Ctrl+K");
    expect(pcText("Show as Markdown (⇧⌘M)")).toBe("Show as Markdown (Ctrl+Shift+M)");
    expect(pcText("Voice input, hold ⌘⌥V to talk")).toBe("Voice input, hold Ctrl+Alt+V to talk");
    expect(pcText("Back  ⌘[")).toBe("Back  Ctrl+[");
    expect(pcText("Hide sidebar  ⌘\\")).toBe("Hide sidebar  Ctrl+\\");
    expect(pcText("No shortcut here")).toBe("No shortcut here");
  });

  it("show an accelerator as the platform writes it", () => {
    expect(acceleratorKeys("Control+Space", false)).toEqual(["⌃", "Space"]);
    expect(acceleratorKeys("Control+Alt+Space", true)).toEqual(["Ctrl", "Alt", "Space"]);
    expect(acceleratorKeys("CommandOrControl+Shift+K", true)).toEqual(["Ctrl", "Shift", "K"]);
    expect(acceleratorKeys("Super+K", true)).toEqual(["Win", "K"]);
  });
});
