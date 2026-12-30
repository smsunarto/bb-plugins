import { useCallback, useContext, useLayoutEffect, useRef } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
  type ExperimentalComposerInput,
  type ExperimentalShortcutPresentation,
  type NewThreadRequest,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { applySelection } from "../composer-settings/apply-selection";
import { pickerParentId } from "../model-picker/catalog";
import { isDraftEmpty } from "../composer-draft";
import { newThreadContract } from "../new-thread/contract";
import { isSideChatComposer } from "../side-chat-composer";
import {
  clearFanoutTargets,
  getFanoutTargets,
  useFanoutScopeKey,
} from "../multi-model-fanout/store";
import { reportBatchResultToast, summarizeBatchResult } from "../multi-model-fanout/report-batch";
import { isPopupOpen, offerFailedSend } from "../new-thread/overlay";
import { hands, takePicks } from "../new-thread/pick-by-hand";
import { buildNewThreadRequestFromComposer } from "./build-request";
import { NewThreadPopupDispatchContext } from "./context";
import { advanceAfterThreadSend } from "./next-action";
import { doesPrimarySubmitRequireModifier, isDispatchShortcutEvent } from "./shortcut";
import { pushDispatchToast } from "./toast-store";

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message.trim().length > 0 ? cause.message : fallback;
}

export interface UseComposerDispatchArgs {
  surface: ExperimentalComposerInput["surface"];
  /** Whether this is the New thread popup's composer or the one on bb's New thread page. */
  startsNewThread: boolean;
  composer: PluginComposerApi;
  isRunning: boolean;
  hasModifierSubmit: boolean;
  primaryShortcut: ExperimentalShortcutPresentation | undefined;
  canPrimarySubmit: boolean;
  canQueue: boolean;
  queued: boolean;
  hasPendingSecrets?: boolean;
  warnPendingSecrets?: () => void;
  submitPrompt: () => void;
  focusEditor: () => void;
}

/**
 * Handles:
 * 1. Cmd/Ctrl+Enter (or Cmd/Ctrl+Shift+Enter if Enter already requires Cmd/Ctrl)
 *    background fire in new-thread composers (both overlay and full-page) without
 *    navigating away, clearing the draft while keeping all selections intact.
 * 2. The same shortcut in an existing idle thread to submit and immediately
 *    advance to the next Next Action thread (falling back to a fresh New Thread).
 * 3. Shift+Enter in the same composers: the popup closes and leaves the page as it is, and the
 *    full page behaves as for the background fire.
 * 4. Multi-model fan-out submission on the full-page new-thread composer.
 *
 * Mid-turn Queue/Steer shortcuts on running threads are left untouched.
 */
export function useComposerDispatch({
  surface,
  startsNewThread,
  composer,
  isRunning,
  hasModifierSubmit,
  primaryShortcut,
  canPrimarySubmit,
  canQueue,
  queued,
  hasPendingSecrets = false,
  warnPendingSecrets,
  submitPrompt,
  focusEditor,
}: UseComposerDispatchArgs) {
  const navigate = useBbNavigate();
  const popupDispatch = useContext(NewThreadPopupDispatchContext);
  const scopeKey = useFanoutScopeKey(composer.key);
  const start = useRpcMutation({ contract: newThreadContract, method: "startThread" });
  const startThreads = useRpcMutation({ contract: newThreadContract, method: "startThreads" });
  const isSideChat = isSideChatComposer(composer);
  const primaryRequiresModifier = doesPrimarySubmitRequireModifier(primaryShortcut);
  /** The composer on screen: null once this one has left, even if its page has come back. */
  const shown = useRef<PluginComposerApi>(null);
  useLayoutEffect(() => {
    shown.current = composer;
    return () => {
      shown.current = null;
    };
  }, [composer]);

  const fireStandaloneNewThread = useCallback(
    (background: boolean): boolean => {
      // A side chat starts only through its tab.
      if (isSideChat) return false;
      const fanoutTargets = getFanoutTargets(scopeKey);
      const isFanout = fanoutTargets.length >= 2;
      if (!background && !isFanout) return false;

      const previousDraft = composer.draft;
      const { selection } = composer;
      const request = buildNewThreadRequestFromComposer(selection, previousDraft);
      if (!selection || !request) return false;

      // Clear draft immediately while preserving project, environment, branch, provider, and model.
      composer.replace({ text: "", mentions: [], attachments: [] });
      const hand = hands.get(composer);
      const picked = hand ? takePicks(hand) : {};
      const targets = [...fanoutTargets];
      const sentFrom = location.pathname;
      /** Whether the person is still where they sent from, and has started nothing else there. */
      const isWaiting = () =>
        shown.current === composer &&
        location.pathname === sentFrom &&
        composer.selection?.projectId === selection.projectId &&
        isDraftEmpty(composer.draft) &&
        !isPopupOpen();

      async function launch(request: NewThreadRequest) {
        if (!isFanout) {
          const { threadId } = await start.mutate(request);
          pushDispatchToast({ kind: "single-success", threadId });
          return;
        }
        const result = await startThreads.mutate({
          request,
          targets: targets.map(({ providerId, model, reasoningLevel }) => ({
            providerId,
            model,
            reasoningLevel,
          })),
        });
        const summary = summarizeBatchResult(result, targets);
        if (summary.launched.length === 0) throw new Error(summary.errorSummary ?? "");
        reportBatchResultToast(summary, { background });
        if (background) return;
        // A next prompt written meanwhile keeps the models it shows.
        if (isDraftEmpty(composer.draft)) clearFanoutTargets(scopeKey);
        // Someone who has moved on has the toast.
        if (isWaiting()) navigate.toThread(summary.launched[0]!.threadId);
      }
      // This path bypasses BB's submit handler. Release only the variant of the draft
      // that succeeded, leaving another prompt or a changed provider alone.
      const parent = pickerParentId(selection.providerId);
      const resetVariant = async () => {
        if (!parent || !isWaiting() || composer.selection?.providerId !== selection.providerId)
          return;
        const { error } = await applySelection(composer, { providerId: parent });
        if (error) pushDispatchToast({ kind: "error", message: error });
      };
      launch(request).then(resetVariant, (cause: unknown) => {
        const error = errorMessage(cause, "Could not start the thread.");
        if (!isWaiting()) {
          offerFailedSend({ prompt: previousDraft, selection, targets, picked, error });
          return;
        }
        composer.replace(previousDraft);
        if (hand) hand.picked = { ...picked, ...hand.picked };
        pushDispatchToast({ kind: "error", message: error });
      });

      if (background) {
        requestAnimationFrame(focusEditor);
      }
      return true;
    },
    [composer, focusEditor, isSideChat, navigate, scopeKey, start, startThreads],
  );

  const handleDispatchKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      // Never interfere with mid-turn Queue/Steer shortcuts when running or when
      // BB exposes an explicit modifier submit action.
      if (isRunning || hasModifierSubmit) return false;
      if (composer.scope.kind === "queued-message" || composer.key.startsWith("sent-message:")) {
        return false;
      }
      if (!isDispatchShortcutEvent(event, { primaryRequiresModifier })) {
        return false;
      }

      event.preventDefault();
      if (hasPendingSecrets) {
        warnPendingSecrets?.();
        return true;
      }
      if (!canPrimarySubmit || queued || canQueue) {
        return true;
      }

      if (surface === "new-thread") {
        if (popupDispatch) {
          popupDispatch.armSend("popup");
          submitPrompt();
          return true;
        }
        if (isSideChat) submitPrompt();
        else fireStandaloneNewThread(true);
        return true;
      }

      if (surface === "thread" && composer.scope.kind === "thread") {
        const currentThreadId = composer.scope.threadId;
        const projectId = composer.scope.projectId;
        submitPrompt();
        advanceAfterThreadSend({
          currentThreadId,
          projectId,
          navigate,
        });
        return true;
      }

      return false;
    },
    [
      canPrimarySubmit,
      canQueue,
      composer.key,
      composer.scope,
      fireStandaloneNewThread,
      hasModifierSubmit,
      hasPendingSecrets,
      isRunning,
      isSideChat,
      navigate,
      popupDispatch,
      primaryRequiresModifier,
      queued,
      submitPrompt,
      surface,
      warnPendingSecrets,
    ],
  );

  /** Sends in bb's place where bb cannot. `stay` keeps the person on the page they are on. */
  const submitNewThread = useCallback(
    (stay: boolean): boolean => {
      if (surface !== "new-thread") return false;
      const staysHere = stay && startsNewThread;
      if (popupDispatch) {
        if (staysHere) popupDispatch.armSend("page");
        return false;
      }
      // bb's own submit would open the thread.
      return fireStandaloneNewThread(staysHere) || staysHere;
    },
    [fireStandaloneNewThread, popupDispatch, startsNewThread, surface],
  );

  return {
    handleDispatchKeyDown,
    submitNewThread,
  };
}
