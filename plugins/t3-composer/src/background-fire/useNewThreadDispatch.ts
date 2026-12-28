import { useCallback, useContext, useMemo, useRef, useState, type RefObject } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  type ComposerDraftSnapshot,
  type ComposerSelection,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { newThreadContract } from "../new-thread/contract";
import { PopupComposer } from "../new-thread/overlay";
import { takePicks } from "../new-thread/hand-picks";
import type { Picked } from "../new-thread/pick-by-hand";
import type { PopupDraft } from "../new-thread/popup-draft";
import { getFanoutTargets } from "../multi-model-fanout/store";
import type { FanoutModelTarget } from "../multi-model-fanout/types";
import { reportBatchResultToast, summarizeBatchResult } from "../multi-model-fanout/report-batch";
import type { NewThreadPopupDispatchApi } from "./context";
import { pushDispatchToast } from "./toast-store";

/** What a send that did not start any thread had in it. */
export interface FailedSend {
  /** Null when another composer drew the popup: bb then puts the prompt back under its key. */
  prompt: ComposerDraftSnapshot | null;
  selection: ComposerSelection;
  targets: readonly FanoutModelTarget[];
  picked: Picked;
  error: string;
}

/**
 * Sends from the New thread popup. Enter closes it through `onSent`; Cmd/Ctrl+Enter keeps it
 * open for the next prompt. Neither waits for the thread: a toast reports it, and `onFailed`
 * gets the prompt back when no thread started, even after the popup unmounts.
 */
export function useNewThreadDispatch({
  draft,
  editorRef,
  onSent,
  onFailed,
}: {
  draft: PopupDraft;
  editorRef: RefObject<HTMLElement | null>;
  onSent: () => void;
  onFailed: (send: FailedSend) => void;
}) {
  const start = useRpcMutation({ contract: newThreadContract, method: "startThread" });
  const startThreads = useRpcMutation({ contract: newThreadContract, method: "startThreads" });
  const composer = useContext(PopupComposer);
  const [error, setError] = useState(draft.error);
  const backgroundArmedRef = useRef(false);

  const armBackgroundFire = useCallback(() => {
    backgroundArmedRef.current = true;
    // Clear on the next macrotask if BB aborts submit before calling `onSubmit`.
    setTimeout(() => {
      backgroundArmedRef.current = false;
    }, 0);
  }, []);

  const dispatchContextValue = useMemo<NewThreadPopupDispatchApi>(
    () => ({
      fanoutScopeKey: draft.key,
      armBackgroundFire,
    }),
    [armBackgroundFire, draft],
  );

  function submit(request: NewThreadRequest) {
    const background = backgroundArmedRef.current;
    backgroundArmedRef.current = false;
    const prompt = draft.latest;
    const selection = composer?.current?.selection ?? {
      projectId: request.projectId,
      environment: request.environment,
      providerId: request.providerId,
      model: request.model,
      reasoningLevel: request.reasoningLevel,
      permissionMode: request.permissionMode,
      serviceTier: request.serviceTier,
    };
    const targets = getFanoutTargets(draft.key);
    // The popup may stay open for another prompt, which starts clean.
    const picked = takePicks(draft.hand);

    async function launch() {
      if (targets.length < 2) {
        const { threadId } = await start.mutate(request);
        pushDispatchToast({
          kind: "single-success",
          threadId,
          heading: background
            ? undefined
            : // A scheduled or held first message has not started a turn.
              request.sendAt !== undefined || request.pluginSubmission !== undefined
              ? "Thread created"
              : "Thread started",
        });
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
      if (summary.launched.length === 0)
        throw new Error(summary.errorSummary ?? "Could not start threads.");
      reportBatchResultToast(summary, { background });
    }
    const settled = launch().catch((cause: unknown) => {
      const message = cause instanceof Error ? cause.message.trim() : "";
      onFailed({
        prompt,
        selection,
        targets,
        picked,
        error: message || "Could not start the thread.",
      });
      if (!prompt) throw cause;
    });

    if (!background) {
      onSent();
      // Otherwise return at once: BB keeps its copy cleared, since `onFailed` has the prompt.
      return prompt ? undefined : settled;
    }
    setError(null);
    requestAnimationFrame(() => {
      editorRef.current?.focus({ preventScroll: true });
    });
  }

  return { submit, error, dispatchContextValue };
}
