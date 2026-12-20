import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Dialog, DialogContent, DialogTitle } from "@bb-plugins/ui/dialog";
import { useLayoutEffect, useState } from "react";
import { createValueStore, createKeyedStore } from "./collapsed-storage.ts";

type Request = {
  captainId: string;
  threadId: string;
  initialKey: string | null;
  trigger: Element | null;
  restoreFocus: boolean;
  resumeOnRemount: boolean;
};
const request = createValueStore<Request | null>(null);
const mounted = createKeyedStore(0);
const destination = createValueStore<HTMLDivElement | null>(null);
// The SDK lightbox portals to the page. A simultaneous Radix modal would
// intercept its Escape and disable pointer events on its controls.
const preview = createValueStore(false);
export function useDeckPreview(active: boolean) {
  useLayoutEffect(() => {
    if (!active || !destination.get()) return;
    preview.set(true);
    return () => preview.set(false);
  }, [active]);
}

export function openDeck(
  captainId: string,
  initialKey: string | null = null,
  trigger: Element | null = document.activeElement,
) {
  request.set({
    captainId,
    threadId: captainId,
    initialKey,
    trigger,
    restoreFocus: true,
    resumeOnRemount: false,
  });
}
export function closeDeck() {
  request.set(null);
}
// Navigation owns focus. Release the modal first and let the exiting
// portal finish closing before moving its queue back to the banner.
export function leaveDeck(targetThreadId?: string) {
  const current = request.get();
  if (!current?.restoreFocus) return;
  // Only a compact cross-thread jump replaces the Captain pane. Keep
  // desktop splits and same-thread form focus outside the modal.
  if (
    targetThreadId &&
    targetThreadId !== current.captainId &&
    window.matchMedia?.(COMPACT_VIEWPORT_QUERY).matches
  ) {
    request.set({ ...current, restoreFocus: false, resumeOnRemount: true });
    return;
  }
  const leaving = { ...current, restoreFocus: false };
  request.set(leaving);
  queueMicrotask(() => {
    if (request.get() === leaving) closeDeck();
  });
}
export function useDeckOpen() {
  const current = request.use();
  return mounted.use(current?.threadId ?? "") > 0 && !!current?.restoreFocus;
}

// Keep the queue and its timers in the composer. If navigation replaces the
// Captain pane, suspend its dialog until that queue mounts again.
export function useDeck(captainId: string) {
  useLayoutEffect(() => {
    mounted.update(captainId, (n) => n + 1);
    return () => {
      mounted.update(captainId, (n) => n - 1);
      const leaving = request.get();
      if (leaving?.resumeOnRemount && leaving.captainId === captainId && !mounted.get(captainId)) {
        request.set({ ...leaving, restoreFocus: true, resumeOnRemount: false });
      }
    };
  }, [captainId]);
  const current = request.use();
  const target = destination.use();
  return current?.captainId === captainId && !current.resumeOnRemount ? target : null;
}
export function TriageOverlay() {
  const current = request.use();
  const open = useDeckOpen();
  const [last, retain] = useState(current);
  if (current && current !== last) retain(current);
  const active = current ?? last;
  if (!active) return null;
  return (
    <DeckDialog
      current={active}
      open={open}
      onClosed={() => {
        if (!request.get()) retain(null);
      }}
    />
  );
}
function DeckDialog({
  current,
  open,
  onClosed,
}: {
  current: Request;
  open: boolean;
  onClosed: () => void;
}) {
  const [target] = useState(() => {
    const node = document.createElement("div");
    node.className = "flex min-h-0 flex-1 flex-col";
    return node;
  });
  useLayoutEffect(() => {
    destination.set(target);
    return () => destination.set(null);
  }, [target]);
  // Keep the target alive during lightbox suspension. The viewer belongs
  // to this portal and would itself unmount if the target were discarded.
  const suspended = preview.use();
  return (
    <Dialog
      open={open && !suspended}
      onOpenChange={(next) => {
        if (!next) closeDeck();
      }}
    >
      <DialogContent
        hideCloseButton
        aria-describedby={undefined}
        className="flex min-h-0 flex-1 flex-col overflow-hidden border-border bg-popover p-0 sm:h-[min(82dvh,52rem)] sm:max-w-[min(54rem,94vw)]"
        compactContentClassName="mt-0 h-[calc(100dvh-var(--bb-drawer-keyboard-inset,0px))] max-h-full rounded-none bg-popover pt-[env(safe-area-inset-top)]"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          target.querySelector<HTMLElement>('[role="toolbar"]')?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          const deck = destination.get();
          if (
            deck &&
            (modalOpen(deck) || deck.querySelector("textarea,[aria-expanded=true][aria-haspopup]"))
          )
            event.preventDefault();
        }}
        onAfterCloseAutoFocus={() => {
          // On compact drawers the callback can run before the banner
          // commits. Wait for its new toolbar before looking up focus.
          queueMicrotask(() => {
            if (request.get()) return;
            onClosed();
            if (!current.restoreFocus) return;
            const trigger = current.trigger;
            const fallback = Array.from(
              document.querySelectorAll<HTMLElement>("[data-captain-review],[data-captain-empty]"),
            ).find(
              (node) =>
                (node.dataset.captainReview ?? node.dataset.captainEmpty) === current.threadId,
            );
            const focus =
              trigger instanceof HTMLElement && trigger.isConnected && trigger !== document.body
                ? trigger
                : fallback;
            focus?.focus({ preventScroll: true });
          });
        }}
      >
        <DialogTitle className="sr-only">Review deck</DialogTitle>
        <div
          ref={(node) => {
            if (node) node.append(target);
          }}
          data-bb-plugin="captain"
          data-bb-plugin-scope-captain=""
          className="flex min-h-0 flex-1 flex-col"
        />
      </DialogContent>
    </Dialog>
  );
}

const modalOpen = (root: HTMLElement) => {
  const owner = root.closest('[role="dialog"]');
  return Array.from(
    document.querySelectorAll(
      'dialog[open],:is([role="dialog"],[aria-modal="true"]):not([inert],[hidden],[aria-hidden="true"]),[data-captain-lightbox]',
    ),
  ).some((node) => node !== owner);
};
