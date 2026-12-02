// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/platform.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// yoji read its OS from the Electron bridge (window.yoji). In bb the page runs in a browser or bb's own shell, so the
// OS comes from the browser; only the key caps depend on it.
import { acceleratorKeys, pcChord, pcText } from "./keyHints";

const platform = (): string => {
  const nav =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as Navigator & { userAgentData?: { platform?: string } });
  return nav?.userAgentData?.platform ?? nav?.platform ?? "";
};

/** Windows and Linux, where Ctrl does what ⌘ does on the Mac and shortcuts read Ctrl+K. */
export const pcKeys = !/mac|iphone|ipad/i.test(platform());

/** "Control+Space" → ["⌃", "Space"] on a Mac, ["Ctrl", "Space"] on Windows and Linux, for kbd hints. */
export const shortcutKeys = (acc: string): string[] => acceleratorKeys(acc, pcKeys);

/** A key cap or chord written the Mac way ('⌘', '⇧D'), as this computer writes it. */
export const keyCap = (k: string): string => (pcKeys ? pcChord(k) : k);

/** A line with shortcut hints written the Mac way ('Search  ⌘K'), as this computer writes them. */
export const keyText = (t: string): string => (pcKeys ? pcText(t) : t);

/** The primary modifier is down: ⌘ on a Mac, Ctrl on Windows and Linux. */
export const primaryDown = (e: { metaKey: boolean; ctrlKey: boolean }): boolean =>
  pcKeys ? e.ctrlKey : e.metaKey;
