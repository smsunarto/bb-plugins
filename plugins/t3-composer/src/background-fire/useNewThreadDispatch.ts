import { openPending, finishPending } from "../new-thread/pending";
import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { newThreadContract } from "../new-thread/contract";
import { clearFanoutTargets, getFanoutTargets } from "../multi-model-fanout/store";
import { reportBatchResultToast, summarizeBatchResult } from "../multi-model-fanout/report-batch";
import type { NewThreadPopupDispatchApi } from "./context";
import { pushDispatchToast } from "./toast-store";

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message.trim().length > 0 ? cause.message : fallback;
}

/**
 * Coordinates ordinary submit, Cmd/Ctrl+Enter background fire, and multi-model
 * fan-out inside `NewThreadOverlay`'s `Popup`.
 */
export function useNewThreadDispatch({
  draftKey,
  editorRef,
  close,
}: {
  draftKey: string;
  editorRef: RefObject<HTMLElement | null>;
  close: (restore: boolean) => void;
}) {
  const navigate = useBbNavigate();
  const start = useRpcMutation({ contract: newThreadContract, method: "startThread" });
  const startThreads = useRpcMutation({ contract: newThreadContract, method: "startThreads" });
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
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
      fanoutScopeKey: draftKey,
      armBackgroundFire,
    }),
    [armBackgroundFire, draftKey],
  );

  const submit = useCallback(
    async (request: NewThreadRequest) => {
      const isBackground = backgroundArmedRef.current;
      backgroundArmedRef.current = false;
      const fanoutTargets = getFanoutTargets(draftKey);
      const isFanout = fanoutTargets.length >= 2;

      if (isBackground) {
        setError(null);
        // Fire asynchronously without closing or navigating so BB clears the draft
        // immediately while preserving project, worktree, branch, provider, and model.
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
              reportBatchResultToast(summarizeBatchResult(result, targetsSnapshot), {
                background: true,
              });
            } catch (cause) {
              pushDispatchToast({
                kind: "error",
                message: errorMessage(cause, "Could not start threads in background."),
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
        requestAnimationFrame(() => {
          editorRef.current?.focus({ preventScroll: true });
        });
        return;
      }

      setError(null);
      const first = request.input.find((part) => part.type === "text");
      setSending(true);
      const id = crypto.getRandomValues(new Uint32Array(4)).join("-");
      try {
        openPending(navigate, {
          id,
          prompt: first?.text.trim() || "New thread",
          model: request.model,
        });

        if (isFanout) {
          const targetsSnapshot = [...fanoutTargets];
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
            const message = summary.errorSummary ?? "Could not start threads.";
            throw new Error(message);
          }
          reportBatchResultToast(summary, { background: false });
          clearFanoutTargets(draftKey);
          finishPending(true);
          close(false);
          navigate.toThread(summary.launched[0]!.threadId);
          return;
        }

        const result = await start.mutate(request);
        finishPending(true);
        close(false);
        navigate.toThread(result.threadId);
      } catch (cause) {
        finishPending(false);
        setSending(false);
        setError(errorMessage(cause, "Could not start the thread."));
        throw cause;
      }
    },
    [close, draftKey, editorRef, navigate, start, startThreads],
  );

  return {
    submit,
    error,
    sending,
    dispatchContextValue,
  };
}
