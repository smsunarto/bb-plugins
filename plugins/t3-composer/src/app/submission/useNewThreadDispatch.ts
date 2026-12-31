import type { Picked } from "../../core/selection";
import { useCallback, useContext, useMemo, useRef, useState, type RefObject } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  type ComposerDraftSnapshot,
  type ComposerSelection,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { newThreadContract } from "../../contract/new-thread";
import { PopupComposer } from "../new-thread/overlay";
import { takePicks } from "../new-thread/pick-by-hand";
import type { PopupDraft } from "../new-thread/popup-draft";
import { getFanoutTargets } from "../fanout/store";
import type { FanoutModelTarget } from "../../core/fanout";
import { reportBatchResultToast, summarizeBatchResult } from "../fanout/report-batch";
import type { AfterSend, NewThreadPopupDispatchApi } from "./context";
import { pushDispatchToast } from "../toasts/toast-store";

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
 * Sends from the New thread popup. Enter and Shift+Enter close it through `onSent`; Cmd/Ctrl+Enter
 * keeps it open for the next prompt. None waits for the thread. After Enter, `onStarted` opens it;
 * otherwise a toast reports it. `onFailed` gets the prompt back when no thread started. Both are
 * called after the popup has unmounted.
 */
export function useNewThreadDispatch({
  draft,
  editorRef,
  onSent,
  onStarted,
  onFailed,
}: {
  draft: PopupDraft;
  editorRef: RefObject<HTMLElement | null>;
  onSent: () => void;
  /** Opens a started thread. False says the user has left `sentFrom`, so nothing opened. */
  onStarted: (threadId: string, sentFrom: string) => boolean;
  onFailed: (send: FailedSend) => void;
}) {
  const start = useRpcMutation({ contract: newThreadContract, method: "startThread" });
  const startThreads = useRpcMutation({ contract: newThreadContract, method: "startThreads" });
  const composer = useContext(PopupComposer);
  const [error, setError] = useState(draft.error);
  const afterSendRef = useRef<AfterSend>("thread");

  const armSend = useCallback((after: AfterSend) => {
    afterSendRef.current = after;
    // Clear on the next macrotask if BB aborts submit before calling `onSubmit`.
    setTimeout(() => {
      afterSendRef.current = "thread";
    }, 0);
  }, []);

  const dispatchContextValue = useMemo<NewThreadPopupDispatchApi>(
    () => ({
      fanoutScopeKey: draft.key,
      armSend,
    }),
    [armSend, draft],
  );

  function submit(request: NewThreadRequest) {
    const after = afterSendRef.current;
    afterSendRef.current = "thread";
    const background = after === "popup";
    const sentFrom = location.pathname;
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
        if (after === "thread" && onStarted(threadId, sentFrom)) return;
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
      if (after === "thread") onStarted(summary.launched[0]!.threadId, sentFrom);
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
