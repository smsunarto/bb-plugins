import { Dialog, DialogContent, DialogTitle } from "@bb-plugins/ui/dialog";
import { useLayoutEffect, useState } from "react";
import { createValueStore, createKeyedStore } from "./collapsed-storage.ts";
import { modalOpen } from "./triage.ts";

type Request = {
  captainId: string;
  threadId: string;
  initialKey: string | null;
  trigger: Element | null;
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
  request.set({ captainId, threadId: captainId, initialKey, trigger });
}
export function closeDeck() {
  request.set(null);
}
export function useDeckOpen() {
  const current = request.use();
  return mounted.use(current?.threadId ?? "") > 0 && !!current;
}

// Keep the queue and its timers in the composer. If navigation replaces the
// Captain pane, suspend its dialog until that queue mounts again.
export function useDeck(captainId: string) {
  useLayoutEffect(() => {
    mounted.update(captainId, (n) => n + 1);
    return () => {
      mounted.update(captainId, (n) => n - 1);
    };
  }, [captainId]);
  const current = request.use();
  const target = destination.use();
  return current?.captainId === captainId ? target : null;
}
export function TriageOverlay() {
  const current = request.use();
  const open = useDeckOpen();
  if (!open || !current) return null;
  return <DeckDialog current={current} />;
}
function DeckDialog({ current }: { current: Request }) {
  const [target] = useState(() => {
    const node = document.createElement("div");
    node.className = "flex min-h-0 flex-1 flex-col";
    return node;
  });
  useLayoutEffect(() => {
    destination.set(target);
    return () => destination.set(null);
  }, [target]);
  const suspended = preview.use();
  if (suspended) return null;
  return (
    <Dialog
      open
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
          if (request.get()) return;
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
