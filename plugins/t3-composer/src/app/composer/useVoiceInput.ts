import type { ExperimentalComposerEditor, ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect, useMemo, useRef } from "react";
import { blurActiveKeyboardInputWithin } from "@bb-plugins/ui/overlay-trigger";
import { useComposerController, useComposerHandle } from "./composer-handle";
import type { useVoiceActionTransition } from "./useVoiceActionTransition";

/** Starts voice input, and puts what bb heard in the draft or sends it. */
export function useVoiceInput(
  voice: ExperimentalComposerInput["voice"],
  playCompletionTransition: ReturnType<
    typeof useVoiceActionTransition
  >["playVoiceCompletionTransition"],
) {
  const composer = useComposerHandle();
  const controller = useComposerController();
  const session = controller.editor;
  const { text } = composer.draft;

  /** The draft before a transcript that is to be sent went in, until bb has that transcript. */
  const unsent = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (unsent.current === null || text === unsent.current) return;
    unsent.current = null;
    void controller.submit({ kind: "transcript" });
  }, [controller, text]);

  const delivery = useMemo<ExperimentalComposerEditor["voice"]>(
    () => ({
      textBeforeCursor: () => session.textBeforeCaret.trim() || null,
      deliverTranscript: (transcript, how) => {
        if (how === "send" && transcript.trim()) unsent.current = composer.draft.text;
        session.insertWords(transcript);
      },
      playCompletionTransition,
    }),
    [composer, playCompletionTransition, session],
  );

  function start(isTouch: boolean) {
    // The keyboard would cover the recording controls.
    if (isTouch && session.editor) blurActiveKeyboardInputWithin(session.editor.view.dom);
    void voice?.start();
  }

  return { delivery, start };
}
