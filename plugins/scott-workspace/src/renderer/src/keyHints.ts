// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/keyHints.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// Shortcut hints are written the Mac way in the app (⌘K, ⇧⌘M, ['⌘', '⌫']); Windows and Linux show them the PC way
// (Ctrl+K, Ctrl+Shift+M, ['Ctrl', 'Backspace']), where Ctrl does what ⌘ does on the Mac.
const MODS: Record<string, string> = { "⌘": "Ctrl", "⌃": "Ctrl", "⌥": "Alt", "⇧": "Shift" };
const KEYS: Record<string, string> = { "⌫": "Backspace", "⏎": "Enter", "↵": "Enter" };
const ORDER = ["Ctrl", "Alt", "Shift"];

/** One Mac key cap or chord ('⌘', '⇧⌘M', '⌫', 'esc') as Windows and Linux write it. */
export function pcChord(chord: string): string {
  const chars = [...chord],
    mods = new Set<string>();
  let i = 0;
  while (i < chars.length && MODS[chars[i]]) mods.add(MODS[chars[i++]]);
  const key = chars.slice(i).join("");
  return [...ORDER.filter((m) => mods.has(m)), ...(key ? [KEYS[key] ?? key] : [])].join("+");
}

/** Every chord in a line of text, like 'Search  ⌘K' or 'Show as Markdown (⇧⌘M)', the PC way. */
export const pcText = (text: string): string => text.replace(/[⌘⌃⌥⇧]+[^\s)]*|[⌫⏎↵]/g, pcChord);

const ACCEL_MAC: Record<string, string> = {
  control: "⌃",
  ctrl: "⌃",
  alt: "⌥",
  option: "⌥",
  shift: "⇧",
  command: "⌘",
  cmd: "⌘",
  cmdorctrl: "⌘",
  commandorcontrol: "⌘",
  super: "⌘",
  meta: "⌘",
};
const ACCEL_PC: Record<string, string> = {
  control: "Ctrl",
  ctrl: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  command: "Win",
  cmd: "Win",
  cmdorctrl: "Ctrl",
  commandorcontrol: "Ctrl",
  super: "Win",
  meta: "Win",
};

/** An Electron accelerator as key caps: "Control+Space" is ["⌃", "Space"] on a Mac and ["Ctrl", "Space"] on a PC. */
export function acceleratorKeys(acc: string, pc: boolean): string[] {
  const names = pc ? ACCEL_PC : ACCEL_MAC;
  return acc
    .split("+")
    .filter(Boolean)
    .map((k) => names[k.toLowerCase()] ?? k);
}
