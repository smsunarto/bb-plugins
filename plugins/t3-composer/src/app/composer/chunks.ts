import { useEffect } from "react";
import { keepChunk } from "./useChunk";

// The composer's own parts that no first paint shows. Each loads once the page is idle, or when
// it is first needed if that comes sooner.

export const loadAttachmentTiles = () => import("./AttachmentTiles");
export const loadMentionMenu = () => import("../mentions/MentionMenu");
export const loadModelPicker = () => import("../model-picker/ModelPickerContent");
export const loadTraitsPanel = () => import("../model-picker/TraitsPanel");

/** Where the browser does not say when it is idle, as Safari does not. */
const IDLE_AFTER_MS = 1_000;

/** Loads every part. One that fails is tried again when it is needed. */
export async function preloadChunks(): Promise<void> {
  await Promise.all(
    [loadAttachmentTiles, loadMentionMenu, loadModelPicker, loadTraitsPanel].map((load) =>
      keepChunk<object>(load),
    ),
  );
}

export function usePreloadedChunks() {
  useEffect(() => {
    const preload = () => void preloadChunks().catch(() => {});
    if (!window.requestIdleCallback) {
      const timer = window.setTimeout(preload, IDLE_AFTER_MS);
      return () => window.clearTimeout(timer);
    }
    const idle = window.requestIdleCallback(preload);
    return () => window.cancelIdleCallback(idle);
  }, []);
}
