import {
  useBbNavigate,
  type ExperimentalComposerInput,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useContext, useEffect, useInsertionEffect, type RefObject } from "react";
import { isDraftEmpty } from "../../core/draft";
import { leadWithHandoff, restoreFollowUp } from "../../core/handoff";
import { canRunAction } from "../../core/submit-gate";
import {
  decideSubmission,
  type SendPlace,
  type SubmissionFacts,
  type SubmissionStep,
} from "../../core/submission";
import { useComposerController, useComposerHandle } from "../composer/composer-handle";
import { isSideChatComposer } from "../composer/side-chat-composer";
import { useUploadSend } from "../composer/useUploadSend";
import { useFanoutScopeKey } from "../fanout/useFanoutTargets";
import { shared } from "../window";
import {
  PENDING_SECRETS_SAVE_BLOCKED_REASON,
  PENDING_SECRETS_SUBMIT_BLOCKED_REASON,
} from "../secrets/state";
import { openPromptStashPicker } from "../templates/draft-templates";
import { useSaveTemplate } from "../templates/useSaveTemplate";
import { NewThreadPopupDispatchContext } from "./context";
import { advanceAfterThreadSend } from "./next-action";
import { doesPrimarySubmitRequireModifier, isDispatchShortcutEvent } from "./shortcut";
import { usePageLaunch } from "./usePageLaunch";

const UPLOADING = "Uploading attachments...";

/** A dismissed popup stays mounted while it slides out. */
const LEAVING_POPUP =
  '[data-t3-new-thread][data-exiting="true"], [data-state="closed"] [data-t3-new-thread]';

type Input = Pick<ExperimentalComposerInput, "id" | "surface" | "destination" | "submission"> & {
  attachments: NonNullable<ExperimentalComposerInput["attachments"]>;
};

/** Whether this composer edits a message that was already sent. */
const editsSentMessage = ({ key }: PluginComposerApi) => key.startsWith("sent-message:");

export function useSendPlace({ id, surface }: Pick<Input, "id" | "surface">): SendPlace {
  const composer = useComposerHandle();
  const popup = useContext(NewThreadPopupDispatchContext);
  if (surface !== "new-thread") return "thread";
  if (popup) return "popup";
  if (isSideChatComposer(composer)) return "side-chat";
  return id === "root-compose-prompt" ? "page" : "embedded";
}

/** Has `lead` put bb's own command first, and returns what undoes bb's trimming afterwards. */
function putHandoffFirst(composer: PluginComposerApi): (() => void) | undefined {
  const { scope } = composer;
  if (scope.kind !== "thread") return;
  const led = leadWithHandoff(composer.draft);
  if (!led) return;
  composer.replace(led.draft);
  const { followUp } = led;
  if (followUp === null) return;
  // bb opens the follow-up's draft while it handles the send.
  return () => {
    const restored = restoreFollowUp(composer.draft, scope.threadId, followUp);
    if (restored) composer.replace(restored);
  };
}

/**
 * The one way out of a composer. Every key, button, command and transcript asks
 * `controller.submit`, `decideSubmission` picks the step from what the composer knows at that
 * moment, and `perform` below carries it out.
 */
export function useSubmission({
  input,
  place,
  formRef,
  inputLocked,
  isVoiceActive,
  secrets,
  showError,
}: {
  input: Input;
  place: SendPlace;
  formRef: RefObject<HTMLFormElement | null>;
  inputLocked: boolean;
  isVoiceActive: boolean;
  secrets: { hasPendingSecrets: boolean; warnPendingSubmit: () => void };
  showError: (message: string) => void;
}) {
  const { surface, destination, submission, attachments } = input;
  const { enter, modifier, isRunning = false, isSubmitting = false } = submission;
  const { items = [], pendingUploads = [], isAttaching = false } = attachments;
  const { hasPendingSecrets } = secrets;
  const composer = useComposerHandle();
  const controller = useComposerController();
  const session = controller.editor;
  const navigate = useBbNavigate();
  const popup = useContext(NewThreadPopupDispatchContext);
  const fanoutScope = useFanoutScopeKey(composer.key);
  const page = usePageLaunch(composer, fanoutScope);

  const { text, mentions } = composer.draft;
  const scope = JSON.stringify(composer.scope);
  const uploadDraft = useCallback(
    () => JSON.stringify([scope, composer.key, attachments.projectId, text, mentions]),
    [attachments.projectId, composer.key, mentions, scope, text],
  );
  const { queued, queue, cancel } = useUploadSend(attachments, uploadDraft, (blur, stay) => {
    if (!inputLocked && !formRef.current?.closest(LEAVING_POPUP))
      void controller.submit({ kind: "resume", blur, stay });
  });
  const isUploading = isAttaching || pendingUploads.length > 0;
  const saveTemplate = useSaveTemplate({ composer, isUploading, showError });

  const hasInput = text.trim().length > 0 || items.length > 0;
  const gate = {
    hasSubmittableInput: hasInput,
    isAttaching,
    isSubmitting,
    voiceActive: isVoiceActive,
    disabled: Boolean(submission.disabled) || hasPendingSecrets,
  };
  const canSend = canRunAction(enter, gate);
  const canQueue =
    pendingUploads.length > 0 &&
    !attachments.error &&
    !isSubmitting &&
    !isVoiceActive &&
    !inputLocked &&
    !hasPendingSecrets;

  const facts = (): SubmissionFacts => ({
    place,
    hasPendingSecrets,
    isQueued: queued,
    canQueue,
    canSend,
    canSendModified: modifier !== null && canRunAction(modifier, gate),
    canSendTranscript: hasInput && canRunAction(enter, gate, { allowVoice: true }),
    isFanout: shared.fanout.get(fanoutScope).length >= 2,
    canStartThreads: page.canStart(),
    isDraftEmpty: isDraftEmpty(composer.draft),
    isUploading,
    canSaveDraft: !composer.isEmpty && !composer.isSubmittingBlocked,
  });

  function sendWithBb(step: Extract<SubmissionStep, { kind: "bb" }>) {
    const sentFrom = composer.scope;
    // Neither a send to somewhere else nor an edited message hands its thread off.
    const mayHandOff = surface === "thread" && destination == null && !editsSentMessage(composer);
    const restoreWhitespace = step.handoff && mayHandOff ? putHandoffFirst(composer) : undefined;
    session.keepPastedLinks();
    popup?.armSend(step.after);
    (step.action === "modifier" ? modifier : enter)?.run?.();
    restoreWhitespace?.();
    if (step.blur) session.blur();
    if (step.advance && sentFrom.kind === "thread")
      advanceAfterThreadSend({
        currentThreadId: sentFrom.threadId,
        projectId: sentFrom.projectId,
        navigate,
      });
  }

  /** Whether it did something. `report` is for a dialog over the composer, which hides its tray. */
  function perform(
    step: SubmissionStep,
    report?: (message: string) => void,
  ): Promise<boolean> | boolean {
    switch (step.kind) {
      case "nothing":
        return false;
      case "warn-secrets":
        secrets.warnPendingSubmit();
        report?.(PENDING_SECRETS_SAVE_BLOCKED_REASON);
        return false;
      case "cancel-queued":
        cancel();
        return true;
      case "queue":
        queue(step.blur, step.stay);
        return true;
      case "bb":
        sendWithBb(step);
        return true;
      case "start-threads":
        page.start(step.stay);
        if (step.stay) requestAnimationFrame(() => session.requestFocus());
        if (step.blur) session.blur();
        return true;
      case "save-template":
        return saveTemplate(report);
      case "open-templates":
        openPromptStashPicker(composer);
        return true;
      case "save-draft":
        return composer
          .submit({ experimental_mode: "queue-if-active", experimental_data: { kind: "draft" } })
          .then(() => true);
    }
  }
  useInsertionEffect(() =>
    controller.connect((intent, report) => perform(decideSubmission(intent, facts()), report)),
  );
  const { key } = composer;
  useEffect(() => shared.composers.add(key, controller), [controller, key]);

  const hasModifier = Boolean(modifier?.run);
  const primaryRequiresModifier = doesPrimarySubmitRequireModifier(enter.shortcut);
  /**
   * Whether `event` is the send-and-carry-on shortcut. A running thread's Queue and Steer keep
   * theirs, and so do messages that are queued or already sent.
   */
  const isBackgroundKey = (event: KeyboardEvent) =>
    !isRunning &&
    !hasModifier &&
    composer.scope.kind !== "queued-message" &&
    !editsSentMessage(composer) &&
    isDispatchShortcutEvent(event, { primaryRequiresModifier });

  const canSubmit = canQueue || (hasInput && canSend);
  const blockedReason = hasPendingSecrets
    ? PENDING_SECRETS_SUBMIT_BLOCKED_REASON
    : submission.disabledReason;
  const title = queued
    ? "Send queued until uploads finish. Cancel send"
    : canQueue
      ? "Send when uploads finish"
      : isAttaching
        ? UPLOADING
        : (!canSubmit && blockedReason) || (submission.title ?? "Submit (Enter)");

  return {
    hasInput,
    hasModifier,
    isBackgroundKey,
    isQueued: queued,
    cancelQueued: cancel,
    canSubmit,
    button: {
      canSubmit,
      icon: queued ? "Clock" : submission.icon,
      label: submission.label,
      title,
      /** Why the button is off, or what it waits for. */
      reason: canQueue ? title : canSubmit ? undefined : isAttaching ? UPLOADING : blockedReason,
      isBusy: isSubmitting || (isAttaching && !canQueue),
    },
  };
}
export type Submission = ReturnType<typeof useSubmission>;
