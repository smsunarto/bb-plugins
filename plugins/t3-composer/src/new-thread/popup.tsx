import { PopupSelection } from "./overlay";
import { PopupSeed } from "./effort";
import { usePresetPicker } from "./preset-picker";
import { type RefObject, useEffect, useId, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import {
  experimental_NewThreadComposer as Composer,
  type ComposerSelection,
} from "@get-bb/plugin-sdk/app";
import { Dialog, DialogContent, DialogTitle, DialogClose } from "@bb-plugins/ui/dialog";
import { Spinner } from "@bb-plugins/ui/spinner";
import { Icon } from "@bb-plugins/ui/icon";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { PersistentResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import { usePrefersReducedMotion } from "@bb-plugins/ui/hooks/use-media-query";
import { NewThreadPopupDispatchContext } from "../background-fire/context";
import { useNewThreadDispatch } from "../background-fire/useNewThreadDispatch";

// The context rows, attachments and toolbar all change height independently.
// Measure the natural content inside the scroll region, never the capped drawer.
export function measureSheet(body: HTMLDivElement) {
  const observer = new ResizeObserver(([entry]) => {
    const editor = body.querySelector<HTMLElement>("[data-promptbox-editor-scroll]");
    if (!entry || !editor) return;
    const chrome = Math.ceil(entry.contentRect.height - editor.offsetHeight);
    body.style.setProperty("--t3-sheet-controls", chrome + "px");
  });
  observer.observe(body);
  return () => observer.disconnect();
}

export default function Popup({
  sheet,
  draftKey,
  seed,
  initialPrompt,
  editorRef,
  closing,
  dismiss: beginExit,
  close,
}: {
  sheet: boolean;
  draftKey: string;
  seed: ComposerSelection;
  initialPrompt?: string;
  editorRef: RefObject<HTMLElement | null>;
  closing: boolean;
  dismiss: () => void;
  close: (restore: boolean) => void;
}) {
  const scope = usePortalScopeProps();
  const titleId = useId();
  const { submit, error, pending, sending, dispatchContextValue } = useNewThreadDispatch({
    draftKey,
    editorRef,
    close,
  });
  useEffect(() => {
    if (error && !sending) editorRef.current?.focus({ preventScroll: true });
  }, [error, sending, editorRef]);
  const status =
    pending &&
    createPortal(
      <output
        {...scope}
        className="pointer-events-none fixed bottom-12 left-2 z-50 flex max-w-[min(15rem,90vw)] items-center gap-2 rounded-md border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-md"
      >
        <Spinner className="size-3.5 shrink-0" />
        <span className="sr-only">Starting thread</span>
        <span className="truncate" title={pending}>
          {pending}
        </span>
      </output>,
      document.body,
    );
  const request = useRef<ComposerSelection | null>(seed.reasoningLevel ? null : seed);
  const { track, picker, onRestore } = usePresetPicker(sending || closing, request);
  const effort = useMemo(() => ({ request, onRestore }), [onRestore]);
  const reduced = usePrefersReducedMotion();

  function dismiss(open: boolean) {
    if (open || sending || closing) return;
    if (reduced || !window.CSS?.supports("transition", "opacity 100ms")) close(true);
    else beginExit();
  }
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => close(true), 100);
    return () => window.clearTimeout(timer);
  }, [closing, close]);
  const content = (
    <>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}

      <NewThreadPopupDispatchContext.Provider value={dispatchContextValue}>
        <PopupSelection.Provider value={track}>
          <PopupSeed.Provider value={effort}>
            <Composer
              draftKey={draftKey}
              initialPrompt={initialPrompt}
              defaultProjectId={seed.projectId}
              defaultEnvironment={seed.environment}
              defaultProviderId={seed.providerId}
              defaultModel={seed.model}
              defaultReasoningLevel={seed.reasoningLevel}
              defaultPermissionMode={seed.permissionMode}
              defaultServiceTier={seed.serviceTier}
              layout="document"
              focusRequest={1}
              onSubmit={submit}
            />
          </PopupSeed.Provider>
        </PopupSelection.Provider>
      </NewThreadPopupDispatchContext.Provider>
    </>
  );
  const icon = <Icon name="X" className="size-4" />;
  const control =
    "flex items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground";
  if (sheet)
    return (
      <>
        {status}
        <PersistentResponsiveDrawerShell
          initialFocusRef={editorRef}
          open={!closing && !sending}
          onOpenChange={dismiss}
          motionDurationMs={reduced ? 0 : closing ? 100 : 150}
          labelledBy={titleId}
        >
          <div
            data-t3-new-thread=""

            className="min-h-0 overflow-y-auto px-3 pb-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <div ref={measureSheet} className="grid grid-cols-[minmax(0,1fr)] gap-1">
              <div className="flex min-w-0 items-center justify-between pl-1">
                <h2 id={titleId} className="truncate text-sm font-medium">
                  New thread
                </h2>
                <button
                  type="button"
                  disabled={sending}
                  aria-label="Close"
                  onClick={() => dismiss(false)}
                  className={control + " size-11 shrink-0"}
                >
                  {icon}
                </button>
              </div>
              {content}
            </div>
          </div>
        </PersistentResponsiveDrawerShell>
      </>
    );
  // A modal Radix root blocks bb's portaled pickers. Only dismiss on the scrim.
  return (
    <Dialog open modal={false} onOpenChange={dismiss}>
      {status}
      {createPortal(
        <div
          {...scope}
          data-t3-scrim=""
          hidden={sending}
          data-exiting={closing}
          aria-hidden
          className="fixed inset-0 z-50 bg-background/60"
        />,
        document.body,
      )}
      <DialogContent
        hideCloseButton
        aria-describedby={undefined}
        data-t3-new-thread=""

        data-exiting={closing}
        inert={closing || sending}
        style={{ animation: "none", display: sending ? "none" : undefined }}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (!(event.target instanceof Element && event.target.hasAttribute("data-t3-scrim")))
            event.preventDefault();
        }}
        className="max-h-[92dvh] max-w-3xl gap-2 max-md:[&_[data-promptbox-action-row]_button]:min-h-11! max-md:[&_[data-promptbox-action-row]_button]:min-w-11! overflow-y-auto p-3 shadow-xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <div className="flex min-w-0 items-center justify-between pl-1">
          <DialogTitle className="sr-only">New thread</DialogTitle>
          {picker}
          <DialogClose
            disabled={sending}
            aria-label="Close"
            className={control + " size-7 max-md:size-11 pointer-coarse:size-11"}
          >
            {icon}
          </DialogClose>
        </div>
        {content}
      </DialogContent>
    </Dialog>
  );
}
