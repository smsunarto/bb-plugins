import {
  experimental_Icon as SdkIcon,
  experimental_VoiceInputButton as VoiceInputButton,
  experimental_VoiceRecordingBar as VoiceRecordingBar,
  type ExperimentalComposerInput,
  type ExperimentalComposerPromptAction as PromptBoxAction,
} from "@get-bb/plugin-sdk/app";
import {
  useRef,
  type ComponentType,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@bb-plugins/ui/button";
import {
  COARSE_POINTER_PROMPT_ACTION_BUTTON_CLASS,
  COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS,
} from "@bb-plugins/ui/coarse-pointer-sizing";
import { Icon } from "@bb-plugins/ui/icon";
import { Spinner } from "@bb-plugins/ui/spinner";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";
import { ComposerPermissionControl } from "./ComposerPermissionControl";
import { TooltipHint } from "./LongPressHint";
import { NewThreadMachineSheet } from "../machine-picker/NewThreadMachineSheet";
import { ComposerModelControls } from "../model-picker/ComposerModelControls";
import { ComposerPlusMenuSlot } from "./PromptBoxActionsMenu";
import { PromptSuggestionAcceptButton } from "../suggestion/PromptSuggestionOverlay";
import { PromptStashToolbarButton } from "../templates/PromptStashToolbarButton";
import { SaveDraftAction } from "./SaveDraftAction";
import type { Submission } from "../submission/useSubmission";
import type { useVoiceActionTransition } from "./useVoiceActionTransition";

function suppressTouchCompatibilityClick(ownerDocument: Document) {
  const clear = () => {
    window.clearTimeout(timeout);
    ownerDocument.removeEventListener("click", handleClick, true);
    ownerDocument.removeEventListener("pointerdown", clear, true);
    ownerDocument.removeEventListener("keydown", clear, true);
  };
  const handleClick = (event: MouseEvent) => {
    if (event.detail === 0) return;
    clear();
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const timeout = window.setTimeout(clear, 1000);
  ownerDocument.addEventListener("click", handleClick, true);
  ownerDocument.addEventListener("pointerdown", clear, true);
  ownerDocument.addEventListener("keydown", clear, true);
}

export interface SendButton {
  state: Submission["button"];
  /** What the send keys do, shown while there is no reason to show. */
  keys: string | undefined;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onTouchSubmit: () => void;
}

function PromptSubmitButton({ state, keys, onClick, onPointerDown, onTouchSubmit }: SendButton) {
  const { canSubmit, icon, isBusy, label, reason, title } = state;
  const touchRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const suppressTouchClickRef = useRef(false);
  const button = (
    <Button
      data-promptbox-submit-action=""
      data-t3-composer-submit-kind={icon ?? "ArrowUp"}
      type="submit"
      size="sm"
      variant="default"
      aria-label={title}
      aria-busy={isBusy}
      disabled={!canSubmit}
      onPointerDown={(event) => {
        suppressTouchClickRef.current = false;
        touchRef.current =
          event.pointerType === "touch" && event.isPrimary && event.button === 0
            ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
            : null;
        onPointerDown(event);
      }}
      onPointerMove={(event) => {
        const touch = touchRef.current;
        if (
          touch &&
          touch.pointerId === event.pointerId &&
          Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 10
        ) {
          touchRef.current = null;
          suppressTouchClickRef.current = true;
        }
      }}
      onPointerCancel={() => {
        if (touchRef.current) suppressTouchClickRef.current = true;
        touchRef.current = null;
      }}
      onPointerUp={(event) => {
        const touch = touchRef.current;
        touchRef.current = null;
        if (!touch || touch.pointerId !== event.pointerId) return;
        suppressTouchClickRef.current = true;
        if (!canSubmit) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 10 ||
          event.clientX < bounds.left ||
          event.clientX >= bounds.right ||
          event.clientY < bounds.top ||
          event.clientY >= bounds.bottom
        ) {
          return;
        }
        suppressTouchCompatibilityClick(event.currentTarget.ownerDocument);
        onTouchSubmit();
      }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        if (suppressTouchClickRef.current && event.detail > 0) {
          event.preventDefault();
          return;
        }
        onClick(event);
      }}
      className={cn(
        "ml-1",
        COARSE_POINTER_PROMPT_ACTION_BUTTON_CLASS,
        "transition-colors",
        label !== undefined && "size-auto h-8 gap-1 px-2",
      )}
    >
      {isBusy ? (
        <Spinner className="size-4" />
      ) : (
        <>
          {icon === undefined || icon === "CornerDownLeft" || icon === "ArrowUp" ? (
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path
                d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : (
            <SdkIcon name={icon} className="size-4" />
          )}
          {label !== undefined ? <span data-promptbox-submit-label="">{label}</span> : null}
        </>
      )}
    </Button>
  );

  const tooltip = reason ?? keys;
  if (!tooltip) return button;

  return (
    <TooltipProvider delayDuration={300}>
      <TooltipHint
        label={tooltip}
        // The keys stay on one line, cut only where the window ends. A reason is a sentence to read.
        tooltipClassName={
          reason ? undefined : "block max-w-(--radix-tooltip-content-available-width) truncate"
        }
      >
        <span data-promptbox-submit-tooltip="" className="inline-flex shrink-0">
          {button}
        </span>
      </TooltipHint>
    </TooltipProvider>
  );
}

export interface VoiceButton {
  input: ExperimentalComposerInput["voice"];
  /** Where the change between the row and the recording bar has come. */
  phase: ReturnType<typeof useVoiceActionTransition>;
  canStart: boolean;
  onStart: () => void;
}

export interface PromptBoxActionRowProps {
  formRef: RefObject<HTMLFormElement | null>;
  surface: ExperimentalComposerInput["surface"];
  executionControls: ReactNode;
  compactBeforeSend: ReactNode;
  promptActions: readonly PromptBoxAction[] | undefined;
  onAttachClick?: () => void;
  onApplyPromptAction: (action: PromptBoxAction) => void;
  ActionsSlot: ComponentType;
  draftSaveAvailable: boolean;
  isTouch: boolean;
  /** The next prompt offered in the empty editor. */
  offer: { prompt: string | null; accept: () => void };
  voice: VoiceButton;
  send: SendButton;
  /** What the round button at the end does. */
  primary: "send" | "stop" | "voice";
  onStop?: () => void;
}

export function PromptBoxActionRow({
  formRef,
  surface,
  executionControls,
  compactBeforeSend,
  promptActions,
  onAttachClick,
  onApplyPromptAction,
  ActionsSlot,
  draftSaveAvailable,
  isTouch,
  offer,
  voice,
  send,
  primary,
  onStop,
}: PromptBoxActionRowProps) {
  const isVoiceActive = voice.phase.showVoiceActionGroup;
  const standardActionsVisibility = isVoiceActive
    ? "pointer-events-none translate-y-1 opacity-0"
    : "translate-y-0 opacity-100";
  const hiddenWhileVoiceActive = isVoiceActive ? true : undefined;

  return (
    <div
      data-promptbox-action-row=""
      data-prompt-suggestion-offered={offer.prompt === null ? undefined : isTouch ? "tap" : "tab"}
      className="relative flex shrink-0 select-none flex-row flex-wrap items-center gap-3 px-3 pb-2 pt-1"
    >
      <VoiceRecordingOverlay voice={voice} submitIcon={send.state.icon} />
      <div
        data-promptbox-expanded-only=""
        data-promptbox-standard-actions=""
        className={cn(
          "flex min-w-9 flex-1 flex-row items-center gap-1 transition-[opacity,transform] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
          standardActionsVisibility,
        )}
        inert={hiddenWhileVoiceActive}
      >
        <ComposerPlusMenuSlot
          actions={promptActions}
          onAttach={onAttachClick}
          onAction={onApplyPromptAction}
        />
        <div data-t3-composer-controls="" aria-live="polite">
          <ComposerModelControls fallback={executionControls} />
        </div>
        <ComposerPermissionControl />
        {surface === "new-thread" ? <NewThreadMachineSheet anchor={formRef} /> : null}
        <ActionsSlot />
      </div>
      <div
        data-promptbox-standard-actions=""
        className={cn(
          "flex min-w-0 max-w-full shrink-0 flex-row flex-wrap items-center justify-end gap-1 transition-[opacity,transform] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
          standardActionsVisibility,
        )}
        inert={hiddenWhileVoiceActive}
      >
        <span data-t3-composer-save-action="" className="contents">
          <SaveDraftAction available={draftSaveAvailable} />
        </span>
        <span data-t3-composer-stash-action="" className="contents">
          <PromptStashToolbarButton />
        </span>
        {compactBeforeSend}
        {!isVoiceActive && primary !== "voice" ? (
          <VoiceStartButton voice={voice} isTouch={isTouch} />
        ) : null}
        {offer.prompt !== null ? (
          <PromptSuggestionAcceptButton isPointerCoarse={isTouch} onAccept={offer.accept} />
        ) : null}
        <div data-promptbox-submit-group="" className="flex shrink-0 flex-row items-center">
          {primary === "stop" ? (
            <StopButton onStop={onStop} />
          ) : primary === "voice" ? (
            <VoiceStartButton voice={voice} isTouch={isTouch} isPrimary />
          ) : (
            <PromptSubmitButton {...send} />
          )}
        </div>
      </div>
    </div>
  );
}

function VoiceRecordingOverlay({
  voice: { input, phase },
  submitIcon,
}: {
  voice: VoiceButton;
  submitIcon: string | undefined;
}) {
  if (!input || !phase.isVoiceActionPresent) return null;
  const visible = phase.isVoiceActionVisible;
  return (
    <div
      data-promptbox-voice-controls=""
      data-voice-transition={phase.voiceActionTransition}
      inert={visible ? undefined : true}
      aria-hidden={visible ? undefined : true}
      className={cn(
        "absolute inset-0 z-10 min-w-0 origin-center transition-[opacity,transform] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] will-change-[opacity,transform] motion-reduce:transition-none",
        visible
          ? "pointer-events-auto translate-y-0 scale-100 opacity-100"
          : "pointer-events-none translate-y-1 scale-[0.985] opacity-0",
      )}
    >
      <VoiceRecordingBar
        isCompact={false}
        state={phase.renderedVoiceActionState}
        delivery={input.delivery}
        levels={input.levels}
        microphoneWarning={input.microphoneWarning}
        submitIcon={submitIcon ?? "ArrowUp"}
        onConfirm={input.stop}
        onSend={input.send}
        onCancel={phase.cancelVoiceInput}
      />
    </div>
  );
}

/** The microphone, beside the round button or, for an empty draft on a touch screen, as it. */
function VoiceStartButton({
  voice: { input, canStart, onStart },
  isTouch,
  isPrimary = false,
}: {
  voice: VoiceButton;
  isTouch: boolean;
  isPrimary?: boolean;
}) {
  if (!input) return null;
  const place = isPrimary
    ? ({ "data-promptbox-submit-action": "", size: "sm", variant: "default" } as const)
    : ({ "data-promptbox-expanded-only": "", size: "icon", variant: "ghost" } as const);
  return (
    <VoiceInputButton
      {...place}
      data-t3-composer-voice=""
      type="button"
      warning={input.microphoneWarning ?? null}
      aria-label={input.isSupported ? "Start voice input" : input.unsupportedMessage}
      disabled={!canStart}
      onPointerDown={(event) => {
        // A touch leaves the editor's focus alone until recording starts.
        if (isTouch && event.button === 0) event.preventDefault();
      }}
      onClick={onStart}
      className={
        isPrimary
          ? cn("ml-1", COARSE_POINTER_PROMPT_ACTION_BUTTON_CLASS, "transition-colors")
          : COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS
      }
    >
      <Icon name="Mic" className="size-4" />
    </VoiceInputButton>
  );
}

function StopButton({ onStop }: { onStop?: () => void }) {
  return (
    <Button
      data-promptbox-submit-action=""
      type="button"
      size="icon"
      variant="secondary"
      aria-label="Stop run"
      data-t3-composer-stop=""
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onStop}
      className={COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS}
    >
      <Icon name="Square" className="size-3.5 fill-current [&_path]:stroke-0" />
    </Button>
  );
}
