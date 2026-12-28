import {
  PopupComposer,
  PopupEditor,
  PopupSelection,
  type PopupPhase,
  type PopupRequest,
} from "./overlay";
import { PopupPicksContext, type PopupPicks } from "./saved-picks";
import { usePresetPicker } from "./preset-picker";
import { type RefObject, useEffect, useId, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import {
  experimental_NewThreadComposer as Composer,
  type ComposerSelection,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Dialog, DialogContent, DialogTitle, DialogClose } from "@bb-plugins/ui/dialog";

import { Icon } from "@bb-plugins/ui/icon";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { PersistentResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import { usePrefersReducedMotion } from "@bb-plugins/ui/hooks/use-media-query";
import { NewThreadPopupDispatchContext } from "../background-fire/context";
import { useNewThreadDispatch } from "../background-fire/useNewThreadDispatch";
import { applySelection } from "../composer-settings/apply-selection";
import { clearFanoutTargets } from "../multi-model-fanout/store";
import type { PromptLinkSeed } from "../prompt-links/events";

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

/** An open popup: its composer handle, prompt link, starting picks and close. */
export default function PopupHost({
  request,
  draftKey,
  selection,
  phase,
  setPhase,
  onClose,
}: {
  request: PopupRequest;
  draftKey: string;
  /** The picks of an unfinished draft from the last time the popup was open. */
  selection: ComposerSelection | null;
  phase: PopupPhase;
  setPhase: (phase: PopupPhase) => void;
  /** Unmounts the popup, keeping an unfinished draft's picks. */
  onClose: (kept: ComposerSelection | null) => void;
}) {
  const composer = useRef<PluginComposerApi>(null);
  const editorRef = useRef<HTMLElement>(null);
  const appliedPromptLinkRef = useRef<PromptLinkSeed | null>(null);
  const { promptLink } = request;
  useEffect(() => {
    if (!promptLink || appliedPromptLinkRef.current === promptLink) return;
    const handle = composer.current;
    if (!handle) return;
    appliedPromptLinkRef.current = promptLink;
    if (typeof handle.replace === "function" && handle.draft?.text !== promptLink.text) {
      handle.replace({ text: promptLink.text, mentions: [] });
    }
    const requested: ComposerSelection = {};
    if (request.projectId) requested.projectId = request.projectId;
    if (promptLink.providerId) requested.providerId = promptLink.providerId;
    if (promptLink.model) requested.model = promptLink.model;
    if (Object.keys(requested).length > 0 && typeof handle.setSelection === "function") {
      void applySelection(handle, requested).then(({ applied, error }) => {
        promptLink.onApplied?.(applied, error);
        return undefined;
      });
    }
  }, [request, promptLink]);
  // A link that names a model and a resumed draft open on their own selection.
  const own: ComposerSelection | null = promptLink
    ? promptLink.providerId || promptLink.model
      ? {
          projectId: request.projectId ?? undefined,
          providerId: promptLink.providerId,
          model: promptLink.model,
        }
      : null
    : selection;
  const seed = own ?? { ...request.saved, projectId: request.projectId ?? undefined };
  return (
    <PopupEditor.Provider value={phase === "focus" ? editorRef : "passive"}>
      <PopupComposer.Provider value={composer}>
        {/* Keep Dialog from remounting the editor as a drawer on resize. */}
        <CompactViewportOverrideProvider isCompactViewport={false}>
          <Popup
            sheet={request.sheet}
            draftKey={draftKey}
            editorRef={editorRef}
            closing={phase === "closing"}
            dismiss={() => setPhase("closing")}
            initialPrompt={promptLink?.text}
            seed={seed}
            following={own === null}
            close={(restore) => {
              const current = composer.current;
              const keep = Boolean(restore && current && !current.isEmpty);
              if (!keep) clearFanoutTargets(draftKey);
              onClose(keep ? current!.selection : null);
              if (restore) request.opener?.focus({ preventScroll: true });
            }}
          />
        </CompactViewportOverrideProvider>
      </PopupComposer.Provider>
    </PopupEditor.Provider>
  );
}

function Popup({
  sheet,
  draftKey,
  seed,
  following,
  initialPrompt,
  editorRef,
  closing,
  dismiss: beginExit,
  close,
}: {
  sheet: boolean;
  draftKey: string;
  seed: ComposerSelection;
  /** Whether `seed` holds the saved picks rather than a selection of its own. */
  following: boolean;
  initialPrompt?: string;
  editorRef: RefObject<HTMLElement | null>;
  closing: boolean;
  dismiss: () => void;
  close: (restore: boolean) => void;
}) {
  const scope = usePortalScopeProps();
  const titleId = useId();
  const { submit, error, sending, dispatchContextValue } = useNewThreadDispatch({
    draftKey,
    editorRef,
    close,
  });
  useEffect(() => {
    if (error && !sending) editorRef.current?.focus({ preventScroll: true });
  }, [error, sending, editorRef]);
  const picks = useMemo<PopupPicks>(() => ({ following, applying: 0 }), [following]);
  const { track, picker } = usePresetPicker(sending || closing, picks);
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
          <PopupPicksContext.Provider value={picks}>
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
          </PopupPicksContext.Provider>
        </PopupSelection.Provider>
      </NewThreadPopupDispatchContext.Provider>
    </>
  );
  const icon = <Icon name="X" className="size-4" />;
  const control =
    "flex items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground";
  if (sheet)
    return (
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
    );
  // A modal Radix root blocks bb's portaled pickers. Only dismiss on the scrim.
  return (
    <Dialog open modal={false} onOpenChange={dismiss}>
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
