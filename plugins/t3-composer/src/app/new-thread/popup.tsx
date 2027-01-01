import { HandPicksContext, PopupComposer, PopupEditor, PopupSelection } from "./context";
import type { PopupRequest } from "./overlay";
import type { PopupPhase } from "./popup-presence";
import { PopupPicksContext, type PopupPicks } from "../bb/saved-picks";
import { usePresetPicker } from "./preset-picker";
import { type RefObject, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  experimental_NewThreadComposer as Composer,
  type ComposerSelection,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Dialog, DialogContent, DialogTitle, DialogClose } from "@bb-plugins/ui/dialog";

import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { PersistentResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import { usePrefersReducedMotion } from "@bb-plugins/ui/hooks/use-media-query";
import { NewThreadPopupDispatchContext } from "../submission/context";
import { usePopupLaunch } from "../submission/usePopupLaunch";
import type { FailedSend } from "../submission/useThreadLauncher";
import { applySelection } from "../composer/apply-selection";
import { areDraftsEqual, isDraftEmpty } from "../../core/draft";
import { PopupDraftContext, type PopupDraft } from "./popup-draft";

// The context rows, attachments and toolbar all change height independently.
// Measure the natural content inside the scroll region, never the capped drawer.
export function measureSheet(body: HTMLDivElement) {
  let last = -Infinity;
  const observer = new ResizeObserver(([entry]) => {
    const editor = body.querySelector<HTMLElement>("[data-promptbox-editor-scroll]");
    if (!entry || !editor) return;
    const chrome = Math.ceil(entry.contentRect.height - editor.offsetHeight);
    // While the editor's height animates, rounding alone must not restart its transition.
    if (Math.abs(chrome - last) <= 1) return;
    last = chrome;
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
  onCancel,
  onSent,
  onStarted,
  onFailed,
}: {
  request: PopupRequest;
  composer: RefObject<PluginComposerApi | null>;
  phase: PopupPhase;
  setPhase: (phase: PopupPhase) => void;
  onClose: () => void;
  /** Closes the popup and keeps nothing of it. */
  onCancel: () => void;
  onSent: () => void;
  onStarted: (threadId: string, sentFrom: string) => boolean;
  onFailed: (send: FailedSend) => void;
}) {
  const editorRef = useRef<HTMLElement>(null);
  const { draft, promptLink } = request;
  // The link this popup opened for. One that comes later finds it open.
  const [ownLink] = useState(promptLink);
  // A link that names a model and a resumed draft open on their own selection.
  const own: ComposerSelection | null = ownLink
    ? ownLink.providerId || ownLink.model
      ? {
          projectId: request.projectId ?? undefined,
          providerId: ownLink.providerId,
          model: ownLink.model,
        }
      : null
    : draft.selection;
  const [following, setFollowing] = useState(own === null);
  const cancel = useEffectEvent(onCancel);
  useEffect(() => {
    if (!promptLink) return;
    const { signal } = promptLink;
    let hasEnded = false;
    // bb may mount the composer after its popup.
    const timer = window.setInterval(apply, 50);
    function end() {
      hasEnded = true;
      window.clearInterval(timer);
      signal.removeEventListener("abort", abandon);
    }
    function abandon() {
      end();
      if (promptLink === ownLink) cancel();
    }
    function apply() {
      const handle = composer.current;
      if (!promptLink || !handle) return;
      end();
      const { text, replaces, projectId, providerId, model } = promptLink;
      // bb may not have put a resumed draft back in the composer yet.
      const present = draft.latest ?? handle.draft;
      if (isDraftEmpty(present) || (replaces && areDraftsEqual(present, replaces))) {
        handle.replace({ text, mentions: [] });
      } else if (promptLink !== ownLink) return promptLink.onFailed();
      promptLink.onShown();
      const requested: ComposerSelection = {};
      if (projectId) requested.projectId = projectId;
      if (providerId) requested.providerId = providerId;
      if (model) requested.model = model;
      if (providerId || model) setFollowing(false);
      if (Object.keys(requested).length === 0) return;
      void applySelection(handle, requested).then(({ applied, error }) =>
        promptLink.onApplied?.(applied, error),
      );
    }
    signal.addEventListener("abort", abandon);
    apply();
    return () => {
      const isLost = !hasEnded;
      end();
      if (isLost) promptLink.onFailed();
    };
  }, [promptLink, ownLink, draft, composer]);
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
            initialPrompt={ownLink?.text}
            seed={seed}
            following={following}
            close={onClose}
            onSent={onSent}
            onStarted={onStarted}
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
  onStarted,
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
  onStarted: (threadId: string, sentFrom: string) => boolean;
  onFailed: (send: FailedSend) => void;
}) {
  const scope = usePortalScopeProps();
  const titleId = useId();
  const { submit, error, dispatch } = usePopupLaunch({
    draft,
    editorRef,
    onSent,
    onStarted,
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
  const [expanded, setExpanded] = useState(false);
  const { track, picker, notice } = usePresetPicker(closing, draft.hand, picks, setDefaults);
  const reduced = usePrefersReducedMotion();
  // The dialog's exit in popup.css, and the sheet's below.
  const exitMs = sheet ? 100 : 300;

  function dismiss(open: boolean) {
    if (open || closing) return;
    if (reduced || !window.CSS?.supports("transition", "opacity 100ms")) close();
    else beginExit();
  }
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => close(), exitMs);
    return () => window.clearTimeout(timer);
  }, [closing, close, exitMs]);
  const content = (
    <>
      {error && (
        <p role="alert" className={cn("text-destructive", !sheet && "px-4 pb-2")}>
          {error}
        </p>
      )}

      <NewThreadPopupDispatchContext.Provider value={dispatch}>
        <PopupSelection.Provider value={track}>
          <PopupPicksContext.Provider value={picks}>
            <HandPicksContext.Provider value={draft.hand}>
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
            </HandPicksContext.Provider>
          </PopupPicksContext.Provider>
        </PopupSelection.Provider>
      </NewThreadPopupDispatchContext.Provider>
    </>
  );
  const icon = <Icon name="X" className="size-4" />;
  const control =
    "flex items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground";
  const windowControl = control + " size-6 rounded-full max-md:size-11 pointer-coarse:size-11";
  if (sheet)
    return (
      <PersistentResponsiveDrawerShell
        initialFocusRef={editorRef}
        open={!closing}
        onOpenChange={dismiss}
        motionDurationMs={reduced ? 0 : closing ? exitMs : 150}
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
          className="fixed inset-0 z-50 bg-black/25 dark:bg-black/50"
        />,
        document.body,
      )}
      <DialogContent
        hideCloseButton
        aria-describedby={undefined}
        data-t3-new-thread="dialog"
        data-exiting={closing}
        data-expanded={expanded}
        inert={closing}
        style={{ animation: "none" }}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (!(event.target instanceof Element && event.target.hasAttribute("data-t3-scrim")))
            event.preventDefault();
        }}
        className="block max-md:[&_[data-promptbox-action-row]_button]:min-h-11! max-md:[&_[data-promptbox-action-row]_button]:min-w-11! overflow-y-auto p-0 shadow-xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <div ref={measureSheet}>
          <div className="flex min-h-11 min-w-0 items-center justify-between gap-2 pr-3 pl-2.5">
            <DialogTitle className="sr-only">New thread</DialogTitle>
            {picker}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <button
                type="button"
                aria-label={expanded ? "Collapse" : "Expand"}
                // The caret stays in the prompt.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setExpanded(!expanded)}
                className={windowControl}
              >
                <Icon name={expanded ? "Minimize2" : "Maximize2"} className="size-3.5" />
              </button>
              <DialogClose aria-label="Close" className={windowControl}>
                <Icon name="X" className="size-3.5" />
              </DialogClose>
            </div>
          </div>
          {notice}
          {content}
        </div>
      </DialogContent>
    </Dialog>
  );
}
