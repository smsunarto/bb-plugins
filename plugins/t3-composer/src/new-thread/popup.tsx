import {
  PopupComposer,
  PopupEditor,
  PopupSelection,
  type PopupPhase,
  type PopupRequest,
} from "./overlay";
import { PopupPicksContext, type PopupPicks } from "./saved-picks";
import { usePresetPicker } from "./preset-picker";
import { type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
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
import { useNewThreadDispatch, type FailedSend } from "../background-fire/useNewThreadDispatch";
import { applySelection } from "../composer-settings/apply-selection";
import type { PromptLinkSeed } from "../prompt-links/events";
import { PopupDraftContext, type PopupDraft } from "./popup-draft";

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

/** An open popup: its prompt link and starting picks. What outlives it is in `NewThreadOverlay`. */
export default function PopupHost({
  request,
  composer,
  phase,
  setPhase,
  onClose,
  onSent,
  onFailed,
}: {
  request: PopupRequest;
  composer: RefObject<PluginComposerApi | null>;
  phase: PopupPhase;
  setPhase: (phase: PopupPhase) => void;
  onClose: () => void;
  onSent: () => void;
  onFailed: (send: FailedSend) => void;
}) {
  const editorRef = useRef<HTMLElement>(null);
  const appliedPromptLinkRef = useRef<PromptLinkSeed | null>(null);
  const { draft, promptLink } = request;
  useEffect(() => {
    if (!promptLink || appliedPromptLinkRef.current === promptLink) return;
    // bb may mount the composer after its popup.
    const timer = window.setInterval(apply, 50);
    function apply() {
      if (!promptLink || promptLink.signal.aborted) return window.clearInterval(timer);
      const handle = composer.current;
      if (!handle) return;
      window.clearInterval(timer);
      appliedPromptLinkRef.current = promptLink;
      if (handle.draft.text !== promptLink.text) {
        handle.replace({ text: promptLink.text, mentions: [] });
      }
      promptLink.onShown();
      const requested: ComposerSelection = {};
      if (request.projectId) requested.projectId = request.projectId;
      if (promptLink.providerId) requested.providerId = promptLink.providerId;
      if (promptLink.model) requested.model = promptLink.model;
      if (Object.keys(requested).length === 0) return;
      void applySelection(handle, requested).then(({ applied, error }) =>
        promptLink.onApplied?.(applied, error),
      );
    }
    apply();
    return () => window.clearInterval(timer);
  }, [request, promptLink, composer]);
  // A link that names a model and a resumed draft open on their own selection.
  const own: ComposerSelection | null = promptLink
    ? promptLink.providerId || promptLink.model
      ? {
          projectId: request.projectId ?? undefined,
          providerId: promptLink.providerId,
          model: promptLink.model,
        }
      : null
    : draft.selection;
  const seed = own ?? { ...request.saved, projectId: request.projectId ?? undefined };
  return (
    <PopupEditor.Provider value={phase === "focus" ? editorRef : "passive"}>
      <PopupComposer.Provider value={composer}>
        {/* Keep Dialog from remounting the editor as a drawer on resize. */}
        <CompactViewportOverrideProvider isCompactViewport={false}>
          <Popup
            sheet={request.sheet}
            draft={draft}
            composer={composer}
            editorRef={editorRef}
            closing={phase === "closing"}
            dismiss={() => setPhase("closing")}
            initialPrompt={promptLink?.text}
            seed={seed}
            following={own === null}
            close={onClose}
            onSent={onSent}
            onFailed={onFailed}
          />
        </CompactViewportOverrideProvider>
      </PopupComposer.Provider>
    </PopupEditor.Provider>
  );
}

function Popup({
  sheet,
  draft,
  seed,
  following,
  initialPrompt,
  composer,
  editorRef,
  closing,
  dismiss: beginExit,
  close,
  onSent,
  onFailed,
}: {
  sheet: boolean;
  draft: PopupDraft;
  seed: ComposerSelection;
  /** Whether `seed` holds the saved picks rather than a selection of its own. */
  following: boolean;
  initialPrompt?: string;
  composer: RefObject<PluginComposerApi | null>;
  editorRef: RefObject<HTMLElement | null>;
  closing: boolean;
  dismiss: () => void;
  close: () => void;
  onSent: () => void;
  onFailed: (send: FailedSend) => void;
}) {
  const scope = usePortalScopeProps();
  const titleId = useId();
  const { submit, error, dispatchContextValue } = useNewThreadDispatch({
    draft,
    editorRef,
    onSent,
    onFailed,
  });
  // Putting a prompt back leaves the caret at its start.
  const [restored] = useState(draft.restore !== null && !sheet);
  useEffect(() => {
    if (restored) composer.current?.focus();
  }, [restored, composer]);
  const picks = useMemo<PopupPicks>(() => ({ following, applying: 0 }), [following]);
  // bb resets an embedded composer to its defaults when the project changes, so a preset makes
  // them what it applies: no other machine or model shows on the way, or lands late.
  const [defaults, setDefaults] = useState(seed);
  const { track, picker } = usePresetPicker(closing, draft.hand, picks, setDefaults);
  const reduced = usePrefersReducedMotion();

  function dismiss(open: boolean) {
    if (open || closing) return;
    if (reduced || !window.CSS?.supports("transition", "opacity 100ms")) close();
    else beginExit();
  }
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => close(), 100);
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
            <PopupDraftContext.Provider value={draft}>
              <Composer
                draftKey={draft.key}
                initialPrompt={initialPrompt}
                defaultProjectId={seed.projectId}
                defaultEnvironment={defaults.environment}
                defaultProviderId={defaults.providerId}
                defaultModel={defaults.model}
                defaultReasoningLevel={defaults.reasoningLevel}
                defaultPermissionMode={defaults.permissionMode}
                defaultServiceTier={defaults.serviceTier}
                layout="document"
                focusRequest={1}
                onSubmit={submit}
              />
            </PopupDraftContext.Provider>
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
        open={!closing}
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
        inert={closing}
        style={{ animation: "none" }}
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
