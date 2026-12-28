import { nanoid } from "nanoid";
import { pendingThread, skipPreview } from "./pending";
import { savedPicks } from "./saved-picks";
import { usePublishNewThreadShortcut } from "./shortcut";
import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot } from "@bb-plugins/ui/hooks/use-media-query";
import { POINTER_COARSE_QUERY } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import type {
  ComposerSelection,
  PluginComposerApi,
  PluginCommandContext,
} from "@get-bb/plugin-sdk/app";
import { createContext, useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { PromptLinkSeed } from "../prompt-links/events";
import { BackgroundFireToastSlot } from "../background-fire/BackgroundFireToastSlot";

export const PopupSelection = createContext<((selection: ComposerSelection) => void) | null>(null);
export const PopupComposer = createContext<RefObject<PluginComposerApi | null> | null>(null);

type PopupComponent = typeof import("./popup").default;
export const PopupEditor = createContext<RefObject<HTMLElement | null> | "passive" | null>(null);
const eventName = "t3-composer:new-thread";

/** One opening of the popup, kept until it closes. */
export interface PopupRequest {
  projectId: string | null;
  saved: ComposerSelection;
  sheet: boolean;
  opener: HTMLElement | null;
  promptLink?: PromptLinkSeed;
}
export type PopupPhase = "focus" | "passive" | "closing";

export function openNewThread({ projectId, navigate }: PluginCommandContext) {
  const unhandled = window.dispatchEvent(
    new CustomEvent(eventName, { cancelable: true, detail: { projectId, source: "command" } }),
  );
  if (unhandled) navigate.toCompose({ projectId: projectId ?? undefined, focusPrompt: true });
}

export function NewThreadOverlay() {
  usePublishNewThreadShortcut();
  // The overlay lives for the tab. Keep its SDK storage key and destination
  // together across popup unmounts, independent of other windows.
  const [draftKey] = useState(() => "t3-composer:new-thread:" + nanoid());
  const [selection, setSelection] = useState<ComposerSelection | null>(null);
  const [phase, setPhase] = useState<PopupPhase>("passive");
  const [request, setRequest] = useState<(PopupRequest & { Popup: PopupComponent }) | null>(null);
  useLayoutEffect(() => {
    const compact = () => getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY);
    let Popup: PopupComponent | undefined;
    let invocation = 0;
    async function loadPopup() {
      Popup = (await import("./popup")).default;
      return Popup;
    }
    const idle = compact()
      ? undefined
      : window.requestIdleCallback?.(
          () => {
            // Retry on demand if speculative loading fails.
            void loadPopup().catch(() => {});
          },
          { timeout: 500 },
        );
    function invalidatePending() {
      window.removeEventListener("keydown", escape, true);
      return ++invocation;
    }
    function escape(key: KeyboardEvent) {
      if (key.key !== "Escape") return;
      key.preventDefault();
      key.stopImmediatePropagation();
      invalidatePending();
    }
    function open(event: Event) {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      // Even a page fallback supersedes a desktop request still loading its chunk.
      const id = invalidatePending();
      if (compact()) return;
      event.preventDefault();
      if (pendingThread()) return;
      // The SDK reports "new-thread" for both page and plugin editors.
      const page = document.getElementById("root-compose-main-panel");
      const editor = page?.querySelector<HTMLElement>('[data-promptbox] [contenteditable="true"]');
      if (
        editor &&
        !editor.closest('[inert],[hidden],[aria-hidden="true"]') &&
        editor.checkVisibility?.() !== false
      ) {
        editor.focus({ preventScroll: true });
        return;
      }
      const sheet = getMediaQuerySnapshot(POINTER_COARSE_QUERY);
      const { projectId, source, promptLink } = event.detail;
      const opener = event.detail.opener ?? document.activeElement;
      function show(component: PopupComponent) {
        flushSync(() => {
          // A hardware keyboard can reopen a touch sheet mid-dismissal.
          setPhase(source === "command" || !sheet ? "focus" : "passive");
          setRequest((current) => {
            if (current && !promptLink) return current;
            return {
              Popup: component,
              saved: savedPicks(),
              sheet,
              projectId: projectId ?? current?.projectId ?? null,
              opener: current?.opener ?? (opener instanceof HTMLElement ? opener : null),
              promptLink,
            };
          });
        });
      }
      if (Popup) return show(Popup);
      window.addEventListener("keydown", escape, true);
      void loadPopup().then(
        (component) => {
          if (id !== invocation) return;
          window.removeEventListener("keydown", escape, true);
          return show(component);
        },
        () => {
          if (id === invocation) window.removeEventListener("keydown", escape, true);
        },
      );
    }
    window.addEventListener("popstate", skipPreview);
    window.addEventListener(eventName, open);
    return () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      invalidatePending();
      window.removeEventListener("popstate", skipPreview);
      window.removeEventListener(eventName, open);
    };
  }, []);
  // Everything an open popup needs beyond this is in its chunk, off the startup bundle.
  return (
    <>
      <BackgroundFireToastSlot
        onNavigateThread={() => {
          if (!pendingThread()) setRequest(null);
        }}
      />
      {request && (
        <request.Popup
          request={request}
          draftKey={draftKey}
          selection={selection}
          phase={phase}
          setPhase={setPhase}
          onClose={(kept) => {
            setSelection(kept);
            setRequest(null);
          }}
        />
      )}
    </>
  );
}
