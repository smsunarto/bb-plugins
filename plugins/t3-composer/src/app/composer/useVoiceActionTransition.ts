import type { ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import { getMediaQuerySnapshot, REDUCED_MOTION_QUERY } from "@bb-plugins/ui/hooks/use-media-query";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";

const VOICE_ACTION_TRANSITION_MS = 180;

export type VoiceActionTransition = "entering" | "active" | "exiting";

function shouldFinishVoiceCompletionTransitionImmediately(): boolean {
  return (
    getMediaQuerySnapshot(REDUCED_MOTION_QUERY) ||
    (typeof document !== "undefined" && document.visibilityState === "hidden")
  );
}

export function currentVoiceActionState(
  voice: ExperimentalComposerInput["voice"],
): "recording" | "transcribing" | null {
  if (voice?.state === "recording") return "recording";
  if (voice?.state === "transcribing") return "transcribing";
  return null;
}

export function useVoiceActionTransition(voice: ExperimentalComposerInput["voice"]) {
  const voiceActionState = currentVoiceActionState(voice);
  const showVoiceActionGroup = voiceActionState !== null;

  const [lastVoiceActionState, setLastVoiceActionState] = useState<"recording" | "transcribing">(
    voiceActionState ?? "recording",
  );
  if (voiceActionState !== null && voiceActionState !== lastVoiceActionState) {
    setLastVoiceActionState(voiceActionState);
  }
  const renderedVoiceActionState = voiceActionState ?? lastVoiceActionState;

  const [prevShown, setPrevShown] = useState(showVoiceActionGroup);
  const [isVoiceActionPresent, setIsVoiceActionPresent] = useState(showVoiceActionGroup);
  const [voiceActionTransition, setVoiceActionTransition] = useState<VoiceActionTransition>(
    showVoiceActionGroup ? "active" : "exiting",
  );

  if (showVoiceActionGroup !== prevShown) {
    setPrevShown(showVoiceActionGroup);
    const reducedMotion = getMediaQuerySnapshot(REDUCED_MOTION_QUERY);
    if (showVoiceActionGroup) {
      setIsVoiceActionPresent(true);
      setVoiceActionTransition(reducedMotion ? "active" : "entering");
    } else {
      setVoiceActionTransition("exiting");
      if (reducedMotion) setIsVoiceActionPresent(false);
    }
  }

  const isVoiceActionVisible = voiceActionTransition === "active";
  const revealFrameRef = useRef<number | null>(null);
  const removalTimeoutRef = useRef<number | null>(null);
  const completionTimeoutRef = useRef<number | null>(null);
  const completionPromiseRef = useRef<Promise<void> | null>(null);
  const completionResolveRef = useRef<(() => void) | null>(null);

  const cancelTimers = useCallback(() => {
    if (revealFrameRef.current !== null) {
      window.cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = null;
    }
    if (removalTimeoutRef.current !== null) {
      window.clearTimeout(removalTimeoutRef.current);
      removalTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    cancelTimers();
    if (voiceActionTransition === "entering") {
      revealFrameRef.current = window.requestAnimationFrame(() => {
        revealFrameRef.current = null;
        setVoiceActionTransition("active");
      });
    } else if (voiceActionTransition === "exiting" && isVoiceActionPresent) {
      removalTimeoutRef.current = window.setTimeout(() => {
        removalTimeoutRef.current = null;
        setIsVoiceActionPresent(false);
      }, VOICE_ACTION_TRANSITION_MS);
    }
  }, [cancelTimers, isVoiceActionPresent, voiceActionTransition]);

  useEffect(
    () => () => {
      cancelTimers();
      if (completionTimeoutRef.current !== null) window.clearTimeout(completionTimeoutRef.current);
      completionResolveRef.current?.();
    },
    [cancelTimers],
  );

  const cancelVoiceInput = useCallback(() => {
    if (revealFrameRef.current !== null) {
      window.cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = null;
    }
    setVoiceActionTransition("exiting");
    voice?.cancel();
  }, [voice]);

  useEffect(() => {
    if (!showVoiceActionGroup || !voice) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isNonImeKey(event, "Escape")) return;
      event.preventDefault();
      event.stopPropagation();
      cancelVoiceInput();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [cancelVoiceInput, showVoiceActionGroup, voice]);

  const playVoiceCompletionTransition = useCallback((): Promise<void> => {
    if (revealFrameRef.current !== null) {
      window.cancelAnimationFrame(revealFrameRef.current);
      revealFrameRef.current = null;
    }
    setVoiceActionTransition("exiting");
    if (shouldFinishVoiceCompletionTransitionImmediately()) {
      if (completionTimeoutRef.current !== null) {
        window.clearTimeout(completionTimeoutRef.current);
        completionTimeoutRef.current = null;
      }
      const resolvePending = completionResolveRef.current;
      completionPromiseRef.current = null;
      completionResolveRef.current = null;
      resolvePending?.();
      return Promise.resolve();
    }
    if (completionPromiseRef.current) return completionPromiseRef.current;
    const transition = new Promise<void>((resolve) => {
      completionResolveRef.current = resolve;
      completionTimeoutRef.current = window.setTimeout(() => {
        completionTimeoutRef.current = null;
        completionPromiseRef.current = null;
        completionResolveRef.current = null;
        resolve();
      }, VOICE_ACTION_TRANSITION_MS);
    });
    completionPromiseRef.current = transition;
    return transition;
  }, []);

  return {
    showVoiceActionGroup,
    renderedVoiceActionState,
    isVoiceActionPresent,
    voiceActionTransition,
    isVoiceActionVisible,
    cancelVoiceInput,
    playVoiceCompletionTransition,
  };
}
