import {
  experimental_ComposerRoot as ComposerRoot,
  experimental_FailedVoiceRecordings as FailedVoiceRecordings,
  experimental_ShortcutHint as AppCommandShortcutHint,
  experimental_useComposerRenderer as useComposerRenderer,
  type ExperimentalComposerEditor,
  type ExperimentalComposerInput,
} from "@get-bb/plugin-sdk/app";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { cn } from "@bb-plugins/ui/utils";
import { submitsOnSelect } from "../../core/mentions";
import { markComposerHost } from "../bb/composer-host";
import type { EditorSession } from "../editor/editor-session";
import { FanoutModelBarSlot } from "../fanout/FanoutModelBarSlot";
import { insertDroppedThreads } from "../mentions/insert-pills";
import { MentionMenuSlot } from "../mentions/MentionMenuSlot";
import { typeaheadAnnouncement, type TypeaheadSuggestion } from "../mentions/typeahead-suggestions";
import { useComposerMenu, type ComposerMenu } from "../mentions/useComposerMenu";
import { useMenuAria } from "../mentions/useMenuAria";
import { SecretPasteTraySlot } from "../secrets/SecretPasteTraySlot";
import { useSecretPaste } from "../secrets/useSecretPaste";
import { useSendPlace, useSubmission } from "../submission/useSubmission";
import { PromptSuggestionDescription } from "../suggestion/PromptSuggestionOverlay";
import { promptSuggestionToAccept, usePromptSuggestion } from "../suggestion/usePromptSuggestion";
import { isTemplateShortcut } from "../templates/shortcut";
import { AttachmentRow } from "./AttachmentRow";
import { usePreloadedChunks } from "./chunks";
import { useComposerController, useComposerHandle } from "./composer-handle";
import { ComposerEditorSlot } from "./ComposerEditorSlot";
import { ComposerPopupHost } from "./ComposerPopupHost";
import { applyPromptAction } from "./prompt-actions";
import { handlePromptEditorKeyDown } from "./prompt-keydown";
import { PromptBoxActionRow } from "./PromptBoxToolbar";
import { useAttachments } from "./useAttachments";
import { useEditorFocus } from "./useEditorFocus";
import { useEditorHeightCap } from "./useEditorHeightCap";
import { usePromptEditor } from "./usePromptEditor";
import { usePromptHistory } from "./usePromptHistory";
import { useTypeaheadMenuMaxHeight } from "./useTypeaheadMenuMaxHeight";
import { useVoiceActionTransition } from "./useVoiceActionTransition";
import { useVoiceInput } from "./useVoiceInput";

const MIN_HEIGHT = 68;
const PLACEHOLDER = "Ask anything. @ to mention files, folders, or sections";
const NO_ATTACHMENTS: NonNullable<ExperimentalComposerInput["attachments"]> = {};

const COLLAPSING_GRID_CLASS =
  "grid transition-[grid-template-rows] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none";

/** What in the box takes a press itself. A press on anything else goes to the editor. */
const INTERACTIVE = [
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "[contenteditable='true']",
  "[data-prompt-mention='true']",
  "[role='button']",
  "[role='link']",
  "[role='menuitem']",
  "[role='option']",
].join(",");

/**
 * Keeps a press on a button BB renders inside the composer, such as the handoff banner's X or a
 * failed recording's Retry, from taking focus off the editor, so a phone's keyboard stays up.
 * Only mousedown: cancelling pointerdown would stop Radix triggers from opening.
 */
function keepEditorFocusOnButtonPress(event: ReactMouseEvent<HTMLElement>): void {
  if (event.target instanceof Element && event.target.closest("button")) event.preventDefault();
}

/** What bb and other plugins may do with this composer's editor. */
function useEditorForBb(
  session: EditorSession,
  { tracker, popups, dismiss }: ComposerMenu,
  voice: ExperimentalComposerEditor["voice"],
): ExperimentalComposerEditor {
  return useMemo(() => {
    const openPopup = () => {
      const { menu } = tracker;
      return menu?.kind === "plugin" && menu.open
        ? popups.find((popup) => popup.key === menu.key)
        : undefined;
    };
    return {
      // bb computes run, submit and upload state itself since 0.51; the box reports only its layout.
      state: { layout: "expanded" },
      insertAtCursor: (draft, block) => session.insert(draft, { block }),
      focus: () => session.focus(),
      focusEnd: () => session.requestFocus(),
      acceptsThreadDrop: () => session.editor?.isEditable === true,
      insertDroppedThreads: (threads, x, y) =>
        insertDroppedThreads(session, tracker, threads, x, y),
      voice,
      openPopup: (pluginId, popupId) => {
        const found = popups.find(
          (popup) => popup.pluginId === pluginId && popup.popup.id === popupId,
        );
        if (!found) return false;
        dismiss();
        tracker.set({ kind: "plugin", key: found.key, open: true });
        return true;
      },
      closePopup: (pluginId) => {
        if (openPopup()?.pluginId !== pluginId) return false;
        dismiss(true);
        return true;
      },
      isPopupOpen: () => openPopup() !== undefined,
    };
  }, [dismiss, popups, session, tracker, voice]);
}

/** The composer: the prompt, what is attached to it, and the row of controls below. */
export function PromptBox({
  id,
  onEscape,
  placeholder = PLACEHOLDER,
  autoFocus = true,
  destination,
  executionControls,
  compactBeforeSend,
  submission: bbSubmission,
  minHeight = MIN_HEIGHT,
  maxHeight,
  mentionTriggers,
  commandTriggers,
  resolveMentionLink,
  mentionMenuPlacement,
  attachments: files = NO_ATTACHMENTS,
  promptActions,
  surface,
  history: sentPrompts,
  voice: voiceInput,
}: ExperimentalComposerInput) {
  const renderer = useComposerRenderer();
  const { inputLocked } = renderer;
  const composer = useComposerHandle();
  const controller = useComposerController();
  const session = controller.editor;
  const isTouch = usePointerCoarse();
  const isCompact = useIsCompactViewport();
  const formRef = useRef<HTMLFormElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [expandedImagePath, setExpandedImagePath] = useState<string | null>(null);

  const place = useSendPlace({ id, surface });
  const isSideChat = place === "side-chat";
  /** The New thread popup or page: not a side chat, nor another plugin's new-thread composer. */
  const startsNewThread = place === "popup" || place === "page";
  /** A side chat's first composer has the shape of the thread composer that takes its place. */
  const isThreadLayout = surface === "thread" || isSideChat;
  const { items = [], pendingUploads, isAttaching = false } = files;

  usePreloadedChunks();
  // The stylesheet finds BB's composer wrapper by this mark, not by an ancestor `:has()`.
  useLayoutEffect(() => markComposerHost(formRef.current, "data-t3-composer-host"), []);
  useLayoutEffect(
    () => (isSideChat ? markComposerHost(formRef.current, "data-t3-side-chat") : undefined),
    [isSideChat],
  );

  const voicePhase = useVoiceActionTransition(voiceInput);
  const isVoiceActive = voicePhase.showVoiceActionGroup;
  const secrets = useSecretPaste();
  const submission = useSubmission({
    input: { id, surface, destination, submission: bbSubmission, attachments: files },
    place,
    formRef,
    inputLocked,
    isVoiceActive,
    secrets,
    showError: renderer.showError,
  });
  const { cancelQueued } = submission;
  const attachments = useAttachments(files, cancelQueued);
  const history = usePromptHistory(sentPrompts, cancelQueued);
  const menu = useComposerMenu({
    mentionTriggers,
    commandTriggers,
    attachments: items,
    isHidden: isVoiceActive,
  });

  const { draft, scope } = composer;
  const { suggestion: offered, dismiss: dismissOffer } = usePromptSuggestion({
    threadId: scope.kind === "thread" ? scope.threadId : null,
    isRunning: bbSubmission.isRunning ?? false,
    isSubmitting: bbSubmission.isSubmitting ?? false,
    inputLocked,
    isDraftEmpty: draft.text.length === 0 && draft.mentions.length === 0,
    hasAttachments: items.length > 0,
    hasPendingUploads: Boolean(pendingUploads?.length),
    isVoiceActive,
    isDisabled: bbSubmission.disabled ?? false,
  });
  function acceptOffer(): boolean {
    const text = promptSuggestionToAccept(offered, session.prompt.text || composer.draft.text);
    if (text === null) return false;
    dismissOffer();
    const prompt = { text, mentions: [] };
    if (!session.insert(prompt, { atEnd: true })) session.write(prompt);
    return true;
  }

  // BB marks the commands it runs on pick (/clear, /compact, /handoff) with `submitOnSelect`;
  // live provider commands like /goal only insert.
  const [commandsPicked, setCommandsPicked] = useState(0);
  useEffect(() => {
    if (commandsPicked > 0) void controller.submit({ kind: "command" });
  }, [commandsPicked, controller]);
  function chooseSuggestion(item: TypeaheadSuggestion) {
    menu.apply(item);
    const { trigger } = menu;
    if (item.kind !== "command" || trigger?.kind !== "command") return;
    if (submitsOnSelect(item, trigger.char)) setCommandsPicked((count) => count + 1);
  }

  const editor = usePromptEditor({
    id,
    placeholder,
    // The offered prompt is drawn in the same grid cell.
    hidesPlaceholder: offered !== null,
    isEditable: !inputLocked && !isVoiceActive,
    isTouch,
    isTaken: Boolean(bbSubmission.isSubmitting) || inputLocked,
    modifierShortcut: bbSubmission.modifier?.shortcut.ariaKeyshortcuts,
    draftScope: JSON.stringify([scope, composer.key, sentPrompts?.resetKey]),
    renderer,
    promptActions,
    tracker: menu.tracker,
    secrets,
    attachments,
    acceptsFiles: files.onAttachFiles !== undefined,
    onKeyDown: (event, keys, isHardwareEnter) =>
      handlePromptEditorKeyDown(
        {
          session,
          keys,
          isTouch,
          dispatchAppCommandKey: renderer.dispatchAppCommandKey,
          menu,
          chooseSuggestion,
          offer: { prompt: offered, dismiss: dismissOffer, accept: acceptOffer },
          onEscape,
          history,
          submission,
          submit: controller.submit,
          startsNewThread,
        },
        event,
        isHardwareEnter,
      ),
  });
  useEditorHeightCap(formRef, maxHeight);
  useEditorFocus(editor, {
    formRef,
    autoFocus,
    isSideChat,
    isTouch,
    minHeight,
    resetKey: sentPrompts?.resetKey,
  });
  useMenuAria(editor, menu);
  useTypeaheadMenuMaxHeight(menuRef, menu.isSuggesting && mentionMenuPlacement === "top");

  const voice = useVoiceInput(voiceInput, voicePhase.playVoiceCompletionTransition);
  const editorForBb = useEditorForBb(session, menu, voice.delivery);

  const { contributions, popup } = menu;
  const canStartVoice = voiceInput?.isSupported === true && !bbSubmission.isSubmitting;
  const primary =
    bbSubmission.isRunning &&
    bbSubmission.onStop &&
    !submission.canSubmit &&
    !isAttaching &&
    !isVoiceActive
      ? "stop"
      : isTouch && !isAttaching && !submission.hasInput && canStartVoice
        ? "voice"
        : "send";

  // A tap that sends in a thread puts a phone's keyboard away, so the reply has the screen.
  const blursOnTap = isThreadLayout && isCompact && isTouch;
  const isTap = useRef(false);

  function handleSubmitPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    const dom = session.editor?.view.dom;
    // The editor keeps focus, and a phone's keyboard its place, through the press.
    if (isTouch || dom?.contains(dom.ownerDocument.activeElement)) event.preventDefault();
  }

  function handleMouseDown(event: ReactMouseEvent<HTMLFormElement>) {
    const { target, currentTarget } = event;
    // React bubbles events from portaled menus here too; those are not the box's chrome.
    if (!(target instanceof Element) || !currentTarget.contains(target)) return;
    if (target.closest(INTERACTIVE) !== null || !session.editor) return;
    event.preventDefault();
    session.focusEnd();
  }

  const failedRecordings = voiceInput?.failedRecordings ?? [];

  return (
    // The form delegates keys and presses from the editor and controls inside it.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      ref={formRef}
      data-promptbox=""
      data-t3-composer=""
      data-promptbox-voice-active={isVoiceActive ? "" : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void controller.submit({ kind: "send", blur: isTap.current });
        isTap.current = false;
      }}
      onKeyDownCapture={(event) => {
        const key = event.nativeEvent;
        const takesBack = submission.isQueued && isNonImeKey(key, "Escape");
        // Not from a menu that React only bubbles through here.
        const isInside = event.currentTarget.contains(event.target as Node);
        const isTemplateKey = isInside && !key.defaultPrevented && isTemplateShortcut(key);
        if (!takesBack && !isTemplateKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (takesBack) cancelQueued();
        else void controller.submit({ kind: "template" });
      }}
      onKeyDown={(event) => menu.handleKeyDown(event.nativeEvent)}
      onMouseDown={handleMouseDown}
      onDragOver={(event) => {
        if (files.onAttachFiles) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!files.onAttachFiles) return;
        event.preventDefault();
        attachments.attach(Array.from(event.dataTransfer?.files ?? []));
      }}
      className="group/promptbox relative w-full"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          attachments.attach(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      {destination ? (
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- keeps focus on BB's buttons inside; adds no interaction of its own.
        <div
          inert={isVoiceActive ? true : undefined}
          className="px-3 pt-1"
          onMouseDown={keepEditorFocusOnButtonPress}
        >
          {destination}
        </div>
      ) : null}
      {voiceInput && failedRecordings.length > 0 ? (
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- keeps focus on BB's buttons inside; adds no interaction of its own.
        <div className="contents" onMouseDown={keepEditorFocusOnButtonPress}>
          <FailedVoiceRecordings
            recordings={failedRecordings}
            className="px-1 pt-1"
            retryDisabled={false}
            onRetry={voiceInput.retry}
            onDownload={voiceInput.download}
            onDiscard={voiceInput.discard}
          />
        </div>
      ) : null}
      <div
        data-promptbox-layout=""
        className={COLLAPSING_GRID_CLASS}
        style={{ gridTemplateRows: "1fr" }}
      >
        <div
          data-promptbox-main=""
          className={cn(
            "min-h-0 overflow-hidden transition-opacity duration-[180ms] motion-reduce:transition-none",
            isVoiceActive && "pointer-events-none",
          )}
        >
          <div data-promptbox-expanded-only="" inert={isVoiceActive ? true : undefined}>
            <SecretPasteTraySlot state={secrets} />
            <AttachmentRow
              attachments={items}
              pendingUploads={pendingUploads}
              attachmentProjectId={files.projectId}
              expandedImagePath={expandedImagePath}
              onExpandedImagePathChange={setExpandedImagePath}
              onRemoveAttachment={files.onUpdate ? attachments.remove : undefined}
            />
            {files.error ? (
              <div className="mx-3 mb-1 mt-1 text-xs text-destructive">{files.error}</div>
            ) : null}
          </div>
          <div data-promptbox-input-region="" className="relative">
            <div data-promptbox-expanded-only="">
              <AppCommandShortcutHint
                shortcut={renderer.focusComposerShortcut}
                className="absolute right-2 top-2 z-20 group-focus-within/promptbox:hidden"
              />
            </div>
            <ComposerEditorSlot
              editor={editor}
              scrollContainerRef={session.scroller}
              inputLocked={inputLocked}
              minHeight={minHeight}
              layout={isThreadLayout ? "thread" : "root-compose"}
              resolveMentionLink={resolveMentionLink}
              promptSuggestion={offered}
            />
            {!isTouch && offered !== null ? (
              <PromptSuggestionDescription editor={editor} suggestion={offered} />
            ) : null}
          </div>
          <ComposerRoot
            rootRef={formRef}
            editor={editorForBb}
            menuRef={menuRef}
            menuOpen={menu.isOpen}
          />
          {/* Mounted with the composer, so a menu that opens with results is still announced. */}
          <p className="sr-only" aria-live="polite" aria-atomic="true">
            {menu.isSuggesting ? typeaheadAnnouncement(menu.state) : ""}
          </p>
          <ComposerPopupHost
            open={menu.isOpen}
            placement={mentionMenuPlacement}
            label={popup?.popup.label ?? "Suggestions"}
            interactive={popup !== null}
            popupKey={popup?.key ?? null}
            popupRef={menuRef}
            composerRef={formRef}
            onClose={menu.dismiss}
          >
            {popup !== null ? (
              <contributions.Popup
                key={popup.key}
                contribution={popup}
                onClose={() => menu.dismiss(true)}
              />
            ) : (
              <MentionMenuSlot
                state={menu.state}
                selectedIndex={menu.selectedIndex}
                listboxId={menu.listboxId}
                onApply={chooseSuggestion}
                onRetry={menu.retry}
                onDismiss={isTouch ? menu.dismiss : undefined}
              />
            )}
          </ComposerPopupHost>
          <FanoutModelBarSlot surface={surface} />
          <PromptBoxActionRow
            formRef={formRef}
            surface={isThreadLayout ? "thread" : surface}
            executionControls={executionControls}
            compactBeforeSend={compactBeforeSend}
            promptActions={promptActions}
            onAttachClick={files.onAttachFiles ? () => fileInputRef.current?.click() : undefined}
            onApplyPromptAction={(action) =>
              applyPromptAction(action, {
                session,
                tracker: menu.tracker,
                triggers: menu.triggers,
                draft: composer.draft,
              })
            }
            ActionsSlot={contributions.Actions}
            draftSaveAvailable={contributions.sendMenuItems.some(
              ({ pluginId, item }) => pluginId === "drafts" && item.id === "drafts",
            )}
            isTouch={isTouch}
            offer={{ prompt: offered, accept: acceptOffer }}
            voice={{
              input: voiceInput,
              phase: voicePhase,
              canStart: canStartVoice,
              onStart: () => voice.start(isTouch),
            }}
            send={{
              state: submission.button,
              keys:
                startsNewThread && !isTouch
                  ? "Enter opens the thread, Shift+Enter stays here"
                  : undefined,
              onPointerDown: handleSubmitPointerDown,
              onClick: (event) => {
                isTap.current = blursOnTap && event.detail > 0;
              },
              onTouchSubmit: () => void controller.submit({ kind: "send", blur: blursOnTap }),
            }}
            primary={primary}
            onStop={bbSubmission.onStop}
          />
        </div>
      </div>
    </form>
  );
}
