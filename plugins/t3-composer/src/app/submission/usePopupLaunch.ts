import type { NewThreadRequest } from "@get-bb/plugin-sdk/app";
import { useContext, useMemo, useState, type RefObject } from "react";
import { reportBatchResultToast } from "../fanout/report-batch";
import { getFanoutTargets } from "../fanout/store";
import { PopupComposer } from "../new-thread/overlay";
import { takePicks } from "../new-thread/pick-by-hand";
import type { PopupDraft } from "../new-thread/popup-draft";
import { pushDispatchToast } from "../toasts/toast-store";
import type { NewThreadPopupDispatchApi } from "./context";
import { createSendDisposition } from "./send-disposition";
import { launchError, useThreadLauncher, type FailedSend } from "./useThreadLauncher";

/**
 * Starts the threads of the New thread popup, which bb hands its requests to. Enter and Shift+Enter
 * close the popup through `onSent`; Cmd/Ctrl+Enter keeps it open for the next prompt. None waits
 * for the thread. After Enter, `onStarted` opens it; otherwise a toast reports it. `onFailed` gets
 * the prompt back when no thread started. Both are called after the popup has unmounted.
 */
export function usePopupLaunch({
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
  const launch = useThreadLauncher();
  const composer = useContext(PopupComposer);
  const [error, setError] = useState(draft.error);
  const [disposition] = useState(createSendDisposition);
  const dispatch = useMemo<NewThreadPopupDispatchApi>(
    () => ({ fanoutScopeKey: draft.key, armSend: disposition.arm }),
    [disposition, draft],
  );

  function submit(request: NewThreadRequest) {
    const after = disposition.take();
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
    // A scheduled or held first message has not started a turn.
    const isHeld = request.sendAt !== undefined || request.pluginSubmission !== undefined;

    const settled = launch(request, targets).then(
      ({ threadId, batch }) => {
        if (batch) reportBatchResultToast(batch, { background });
        if (after === "thread" && onStarted(threadId, sentFrom)) return;
        if (batch) return;
        const heading = isHeld ? "Thread created" : "Thread started";
        pushDispatchToast({
          kind: "single-success",
          threadId,
          heading: background ? undefined : heading,
        });
      },
      (cause: unknown) => {
        onFailed({ prompt, selection, targets, picked, error: launchError(cause) });
        if (!prompt) throw cause;
      },
    );

    if (!background) {
      onSent();
      // Otherwise return at once: bb keeps its copy cleared, since `onFailed` has the prompt.
      return prompt ? undefined : settled;
    }
    setError(null);
    requestAnimationFrame(() => editorRef.current?.focus({ preventScroll: true }));
  }

  return { submit, error, dispatch };
}
