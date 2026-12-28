import { useSettings, type PluginContentScriptContext } from "@get-bb/plugin-sdk/app";
import { useEffect } from "react";

import { UI_FONT_STACKS, normalizeUiFont } from "../shared/ui-font.ts";

const UI_FONT_PROPERTY = "--bb-monokai-ui-font";
/** The last font the setting named in this browser. */
const UI_FONT_KEY = "bb-monokai:ui-font";

interface StyleTarget {
  getPropertyPriority(name: string): string;
  getPropertyValue(name: string): string;
  removeProperty(name: string): string;
  setProperty(name: string, value: string, priority?: string): void;
}

export function applyUiFontPreference(style: StyleTarget, value: unknown): () => void {
  const previousValue = style.getPropertyValue(UI_FONT_PROPERTY);
  const previousPriority = style.getPropertyPriority(UI_FONT_PROPERTY);
  style.setProperty(
    UI_FONT_PROPERTY,
    UI_FONT_STACKS[normalizeUiFont(typeof value === "string" ? value : "")],
  );
  // Compare the browser's serialized declaration, including its priority.
  const appliedValue = style.getPropertyValue(UI_FONT_PROPERTY);
  const appliedPriority = style.getPropertyPriority(UI_FONT_PROPERTY);
  let disposed = false;

  return () => {
    if (disposed) return;
    disposed = true;
    if (
      style.getPropertyValue(UI_FONT_PROPERTY) !== appliedValue ||
      style.getPropertyPriority(UI_FONT_PROPERTY) !== appliedPriority
    )
      return;
    if (previousValue.length === 0) {
      style.removeProperty(UI_FONT_PROPERTY);
    } else {
      style.setProperty(UI_FONT_PROPERTY, previousValue, previousPriority);
    }
  };
}

/** Gives up the remembered font once the setting takes over, so a reload that ends this
 *  content script later cannot take the setting's identical font with it. */
let releaseRemembered: (() => void) | undefined;

/** Draw the last known font from the first frame, before the setting is read. */
export function mountRememberedUiFont({
  signal,
}: Pick<PluginContentScriptContext, "signal">): (() => void) | undefined {
  let remembered: string | null = null;
  try {
    remembered = localStorage.getItem(UI_FONT_KEY);
  } catch {
    // Without storage the theme's own fallback stands until the setting arrives.
  }
  if (remembered === null || signal.aborted) return undefined;
  const restore = applyUiFontPreference(document.documentElement.style, remembered);
  const release = () => {
    signal.removeEventListener("abort", release);
    if (releaseRemembered === release) releaseRemembered = undefined;
    restore();
  };
  releaseRemembered = release;
  signal.addEventListener("abort", release, { once: true });
  return release;
}

export function UiFontBridge(): null {
  const { values } = useSettings();
  const uiFont = values?.uiFont;

  useEffect(() => {
    if (uiFont === undefined) return;
    try {
      localStorage.setItem(UI_FONT_KEY, String(uiFont));
    } catch {
      // The next load then starts from the theme's fallback again.
    }
    releaseRemembered?.();
    return applyUiFontPreference(document.documentElement.style, uiFont);
  }, [uiFont]);

  return null;
}
