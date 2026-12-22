import { useCallback, useContext } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
  type ExperimentalComposerInput,
  type ExperimentalShortcutPresentation,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { newThreadContract } from "../new-thread/contract";
import { isSideChatComposer } from "../side-chat-composer";
import {
  clearFanoutTargets,
  getFanoutTargets,
  useFanoutScopeKey,
} from "../multi-model-fanout/store";
import { reportBatchResultToast, summarizeBatchResult } from "../multi-model-fanout/report-batch";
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
 * 3. Multi-model fan-out submission on the full-page new-thread composer.
 *
 * Mid-turn Queue/Steer shortcuts on running threads are left untouched.
 */
export function useComposerDispatch({
  surface,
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

  const fireStandaloneNewThread = useCallback(
    (background: boolean): boolean => {
      // A side chat starts only through its tab.
      if (isSideChat) return false;
      const fanoutTargets = getFanoutTargets(scopeKey);
      const isFanout = fanoutTargets.length >= 2;
      if (!background && !isFanout) return false;

      const previousDraft = composer.draft;
      const request = buildNewThreadRequestFromComposer(composer.selection, previousDraft);
      if (!request) return false;

      // Clear draft immediately while preserving project, environment, branch, provider, and model.
      composer.replace({ text: "", mentions: [], attachments: [] });

      if (isFanout) {
        const targetsSnapshot = [...fanoutTargets];
        void (async () => {
          try {
            const result = await startThreads.mutate({
              request,
              targets: targetsSnapshot.map(({ providerId, model, reasoningLevel }) => ({
                providerId,
                model,
                reasoningLevel,
              })),
            });
            const summary = summarizeBatchResult(result, targetsSnapshot);
            if (summary.launched.length === 0) {
              if (!background) {
                composer.replace({
                  text: previousDraft.text,
                  mentions: previousDraft.mentions,
                  attachments: previousDraft.attachments,
                });
              }
              pushDispatchToast({
                kind: "error",
                message: summary.errorSummary ?? "Could not start threads.",
              });
              return;
            }
            reportBatchResultToast(summary, { background });
            if (!background) {
              clearFanoutTargets(scopeKey);
              navigate.toThread(summary.launched[0]!.threadId);
            }
          } catch (cause) {
            if (!background) {
              composer.replace({
                text: previousDraft.text,
                mentions: previousDraft.mentions,
                attachments: previousDraft.attachments,
              });
            }
            pushDispatchToast({
              kind: "error",
              message: errorMessage(cause, "Could not start threads."),
            });
          }
        })();
      } else {
        void (async () => {
          try {
            const result = await start.mutate(request);
            pushDispatchToast({
              kind: "single-success",
              threadId: result.threadId,
            });
          } catch (cause) {
            pushDispatchToast({
              kind: "error",
              message: errorMessage(cause, "Could not start the thread in background."),
            });
          }
        })();
      }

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
          popupDispatch.armBackgroundFire();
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

  const submitFanoutIfActive = useCallback((): boolean => {
    if (surface !== "new-thread" || popupDispatch !== null) return false;
    return fireStandaloneNewThread(false);
  }, [fireStandaloneNewThread, popupDispatch, surface]);

  return {
    handleDispatchKeyDown,
    submitFanoutIfActive,
  };
}
