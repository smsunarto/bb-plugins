import { noteEdit } from "./composer-settings/useSettingKeywords";
import { PopupEditor } from "./new-thread/overlay";
import {
  experimental_ComposerRoot as ComposerRoot,
  experimental_FailedVoiceRecordings as FailedVoiceRecordings,
  experimental_ShortcutHint as AppCommandShortcutHint,
  experimental_useComposerCommandSearch as useComposerCommandSearch,
  experimental_useComposerContributions as useComposerContributions,
  experimental_useComposerMentionSearch as useComposerMentionSearch,
  experimental_useComposerRenderer as useComposerRenderer,
  type ComposerAttachment,
  type ComposerDraft,
  type ComposerDraftSnapshot,
  type ComposerMention,
  type ExperimentalComposerCommandSuggestion,
  type ExperimentalComposerEditor,
  type ExperimentalComposerEditorState,
  type ExperimentalComposerInput,
  type ExperimentalDroppedThreadMention,
  type ExperimentalComposerPromptAction as PromptBoxAction,
} from "@get-bb/plugin-sdk/app";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { useEditor, type Editor } from "@tiptap/react";
import { nanoid } from "nanoid";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { flushSync } from "react-dom";
import {
  pillDismissedRangeEnd,
  findActiveTrigger,
  type TypeaheadTrigger,
} from "./mentions/find-active-trigger";
import {
  attachmentMentionGroup,
  type MenuMentionSuggestion,
  type TypeaheadSuggestion,
} from "./mentions/typeahead-suggestions";
import { ComposerPopupHost } from "./ComposerPopupHost";
import { markComposerHost } from "./composer-host";
import { isInOpenedSideChat, isSideChatComposer } from "./side-chat-composer";
import { useChunk } from "./useChunk";
import { useComposerHandle } from "./composer-handle";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { blurActiveKeyboardInputWithin } from "@bb-plugins/ui/overlay-trigger";
import { isImeComposing, isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import {
  observedBorderBoxBlockSize,
  observeSharedResize,
} from "@bb-plugins/ui/lib/shared-resize-observer";
import { cn } from "@/lib/utils";
import { AttachmentPreview } from "./AttachmentPreview";
import {
  promptSuggestionToAccept,
  usePromptSuggestion,
} from "./prompt-suggestion/usePromptSuggestion";
import { areDraftsEqual } from "./composer-draft";
import {
  commandMentionTarget,
  isBuiltinHandoff,
  submitsOnSelect,
  mentionInRange,
  sameMention,
  shiftMention,
  type MentionTarget,
} from "./editor/composer-mentions";
import { refreshPromptDecorations } from "./editor/prompt-decoration-extension";
import { promptEditorExtensions } from "./editor/prompt-editor-extensions";
import { AttachmentHistory, attachmentHistoryTransaction } from "./editor/attachment-history";
import {
  cancelPromptThreadLinkPaste,
  createPromptThreadLinkPasteExtension,
} from "./editor/prompt-thread-link-paste";
import {
  promptEditorClipboardTextFromSlice,
  promptEditorContentFromValue,
  promptEditorCopiedSlice,
  promptEditorInlineContentFromValue,
  promptEditorValueFromDoc,
  type PromptEditorMentionAttrs,
  type PromptEditorValue,
} from "./editor/prompt-editor-serialization";
import { removeEmptyBlockquotes } from "./editor/prompt-editor-blockquote";
import { useHeldRows } from "./mentions/useHeldRows";
import { MentionMenu, typeaheadAnnouncement, typeaheadOptionId } from "./mentions/MentionMenu";
import {
  inlinePromptMentionTarget,
  mayBeInlinePrompt,
  useInlinePromptNames,
} from "./inline-prompts/useInlinePrompts";
import { useTypeaheadMenuMaxHeight } from "./useTypeaheadMenuMaxHeight";
import {
  blurPromptEditor,
  COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY,
  ComposerEditorSlot,
} from "./ComposerEditorSlot";
import { useUploadSend } from "./useUploadSend";
import { canRunAction } from "./composer-submit-gate";
import {
  handlePromptEditorPaste,
  promptActionCommandFromAction,
  type PromptActionCommand,
} from "./prompt-clipboard";
import { handlePromptEditorKeyDown, type PromptHistorySession } from "./prompt-keydown";
import {
  computeNextTriggerState,
  deriveTypeaheadDisplay,
  type ComposerMenuState,
  type DismissedTriggerRange,
} from "./prompt-trigger-sync";
import { PromptBoxActionRow } from "./PromptBoxToolbar";
import { SecretPasteTraySlot } from "./secret-paste/SecretPasteTraySlot";
import {
  PENDING_SECRETS_SUBMIT_BLOCKED_REASON,
  useSecretPaste,
} from "./secret-paste/useSecretPaste";
import { usePromptStashShortcut } from "./prompt-stash/usePromptStashShortcut";
import { useVoiceActionTransition } from "./useVoiceActionTransition";
import { useComposerDispatch } from "./background-fire/useComposerDispatch";
import { FanoutModelBarSlot } from "./multi-model-fanout/FanoutModelBarSlot";

const PROMPTBOX_MIN_HEIGHT = 68;
const DEFAULT_MENTION_TRIGGER = "@";
const PROMPTBOX_SELECTION_REVEAL_MARGIN = 12;

function hasWhitespaceAfterPosition(doc: ProseMirrorNode, position: number): boolean {
  const nextNode = doc.resolve(position).nodeAfter;
  if (!nextNode) {
    return false;
  }
  if (nextNode.isText) {
    return /^\s/u.test(nextNode.text ?? "");
  }
  return nextNode.type.name === "hardBreak";
}

function mentionPillTrailingText(doc: ProseMirrorNode, position: number): string {
  return hasWhitespaceAfterPosition(doc, position) ? "" : " ";
}

const COLLAPSING_GRID_CLASS =
  "grid transition-[grid-template-rows] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none";

function uniqueAttachmentName(name: string, takenNames: ReadonlySet<string>): string {
  const extensionStart = name.lastIndexOf(".");
  const stem = extensionStart > 0 ? name.slice(0, extensionStart) : name;
  const extension = extensionStart > 0 ? name.slice(extensionStart) : "";
  let candidate = name;
  for (let index = 2; takenNames.has(candidate); index += 1) {
    candidate = `${stem} ${index}${extension}`;
  }
  return candidate;
}

function withUniqueAttachmentNames(
  files: readonly File[],
  existingNames: ReadonlySet<string>,
): File[] {
  const takenNames = new Set(existingNames);
  return files.map((file) => {
    const name = uniqueAttachmentName(file.name, takenNames);
    takenNames.add(name);
    return name === file.name
      ? file
      : new File([file], name, {
          type: file.type,
          lastModified: file.lastModified,
        });
  });
}

interface AttachmentHistoryEntry {
  attachments: readonly ComposerAttachment[] | null;
  draftKey: string | null;
  positions: number[];
  present: boolean;
}

function recordAttachmentHistory(view: EditorView, id: string, present: boolean): void {
  view.dispatch(attachmentHistoryTransaction(view.state.tr, id, present));
  view.dispatch(closeHistory(view.state.tr));
}

interface PromptEditorValueKey {
  text: string;
  mentions: readonly ComposerMention[];
}

interface PromptEditorSelectionRevealArgs {
  editor: Editor;
  scrollContainer: HTMLElement;
}

type PromptBoxMouseDownEvent = ReactMouseEvent<HTMLFormElement>;

interface PromptActionInsertionRange {
  from: number;
  to: number;
}

const PROMPTBOX_INTERACTIVE_TARGET_SELECTOR = [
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

export function arePromptEditorValuesEqual(
  left: PromptEditorValueKey | null,
  right: PromptEditorValueKey,
): boolean {
  if (left === null) return false;
  if (left.text !== right.text) return false;
  if (left.mentions === right.mentions) return true;
  if (left.mentions.length !== right.mentions.length) return false;
  for (let index = 0; index < left.mentions.length; index += 1) {
    if (!sameMention(left.mentions[index]!, right.mentions[index]!)) {
      return false;
    }
  }
  return true;
}

function runAfterClipboardCut(callback: () => void): void {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(callback);
    return;
  }

  setTimeout(callback, 0);
}

function revealPromptEditorSelection({
  editor,
  scrollContainer,
}: PromptEditorSelectionRevealArgs): void {
  const scrollContainerRect = scrollContainer.getBoundingClientRect();
  if (scrollContainerRect.height <= 0) return;

  let selectionRect: ReturnType<Editor["view"]["coordsAtPos"]>;
  try {
    selectionRect = editor.view.coordsAtPos(editor.state.selection.head);
  } catch {
    return;
  }

  const topOverflow =
    selectionRect.top - scrollContainerRect.top - PROMPTBOX_SELECTION_REVEAL_MARGIN;
  if (topOverflow < 0) {
    scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop + topOverflow);
    return;
  }

  const bottomOverflow =
    selectionRect.bottom - scrollContainerRect.bottom + PROMPTBOX_SELECTION_REVEAL_MARGIN;
  if (bottomOverflow > 0) {
    scrollContainer.scrollTop += bottomOverflow;
  }
}

/**
 * Keeps a press on a button BB renders inside the composer, such as the handoff banner's X or a
 * failed recording's Retry, from taking focus off the editor, so a phone's keyboard stays up.
 * Only mousedown: cancelling pointerdown would stop Radix triggers from opening.
 */
function keepEditorFocusOnButtonPress(event: ReactMouseEvent<HTMLElement>): void {
  if (event.target instanceof Element && event.target.closest("button")) event.preventDefault();
}

function isPromptBoxChromeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;

  return target.closest(PROMPTBOX_INTERACTIVE_TARGET_SELECTOR) === null;
}

function promptActionTextImmediatelyBeforeCursor(editor: Editor, actionText: string): boolean {
  if (!editor.state.selection.empty) {
    return false;
  }

  const before = editor.state.doc.textBetween(0, editor.state.selection.from, "\n", "\n");
  return before.endsWith(actionText);
}

function withLeadingCommand(
  value: { text: string; mentions: readonly ComposerMention[] },
  command: PromptActionCommand,
): PromptEditorValue {
  const leadingCommand = value.mentions.find(
    (mention) => mention.kind === "command" && mention.from === 0,
  );
  const rest = value.text.slice(leadingCommand?.to ?? 0).trimStart();
  const prefix = `${command.serializedText}${command.trailingText}`;
  const shift = prefix.length - (value.text.length - rest.length);
  return {
    text: `${prefix}${rest}`,
    mentions: [
      mentionInRange(command.target, 0, command.serializedText.length),
      ...value.mentions
        .filter((mention) => mention !== leadingCommand)
        .map((mention) => shiftMention(mention, shift)),
    ],
  };
}

function skillsTriggerInsertionRange(
  editor: Editor,
  action: PromptBoxAction,
  triggers: readonly TypeaheadTrigger[],
): PromptActionInsertionRange | null {
  const selection = editor.state.selection;
  if (!selection.empty) {
    return { from: selection.from, to: selection.to };
  }
  if (promptActionTextImmediatelyBeforeCursor(editor, action.text)) {
    return null;
  }
  const activeTrigger = findActiveTrigger(editor, triggers);
  if (
    activeTrigger !== null &&
    activeTrigger.kind === "command" &&
    activeTrigger.char === action.text &&
    activeTrigger.to === selection.from
  ) {
    return null;
  }
  return { from: selection.from, to: selection.to };
}

export function suppressPromptEditorAnchorActivation(event: Event): boolean {
  if (!(event.target instanceof Element)) return false;
  if (event.target.closest("a[href]") === null) return false;

  event.preventDefault();
  event.stopPropagation();
  return true;
}

function focusEditorAtEnd(editor: Editor): void {
  const transaction = editor.state.tr
    .setSelection(TextSelection.atEnd(editor.state.doc))
    .scrollIntoView();
  editor.view.dispatch(transaction);
  editor.view.focus();
}

const SAFARI_POST_COMPOSITION_KEYDOWN_WINDOW_MS = 500;

function isIPadOSWebKit(): boolean {
  if (typeof navigator === "undefined") return false;

  const isAppleWebKit =
    /Apple Computer/u.test(navigator.vendor) && /\bAppleWebKit\//u.test(navigator.userAgent);
  const isIPad =
    navigator.platform === "iPad" ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 2);
  return isAppleWebKit && isIPad;
}

function usePostCompositionKeyDownEvents(): WeakSet<KeyboardEvent> {
  const [events] = useState(() => new WeakSet<KeyboardEvent>());
  return events;
}

function isIPadHardwareEnterCandidate(event: KeyboardEvent): boolean {
  return isNonImeKey(event, "Enter") && (event.code === "Enter" || event.code === "NumpadEnter");
}

const loadAntigravityCommands = () => import("./antigravity-commands");
const NO_ATTACHMENT_CONFIG: NonNullable<ExperimentalComposerInput["attachments"]> = {};

// oxlint-disable-next-line complexity/complexity -- upstream composer code kept as forked so later syncs merge cleanly.
export function PromptBoxInternal({
  id,
  onEscape,
  placeholder = "Ask anything. @ to mention files, folders, or sections",
  autoFocus = true,
  destination,
  executionControls,
  compactBeforeSend,
  submission,
  minHeight = PROMPTBOX_MIN_HEIGHT,
  maxHeight,
  mentionTriggers: mentionTriggerChars,
  commandTriggers: commandTriggerChars,
  resolveMentionLink: mentionResolveLink,
  mentionMenuPlacement,
  attachments: attachmentConfig = NO_ATTACHMENT_CONFIG,
  promptActions,
  surface,
  history,
  voice,
}: ExperimentalComposerInput) {
  const renderer = useComposerRenderer();
  const rendererRef = useRef(renderer);
  rendererRef.current = renderer;
  const composer = useComposerHandle();
  const isSideChat = isSideChatComposer(composer);
  const scopeKind = composer.scope.kind;
  /** A side chat's first composer has the shape of the thread composer that takes its place. */
  const isThreadLayout = surface === "thread" || isSideChat;
  const composerDraft = composer.draft;
  const value = composerDraft.text;
  const mentionRanges = composerDraft.mentions;
  const onChange = useCallback(
    (text: string, mentions: readonly ComposerMention[]) => composer.replace({ text, mentions }),
    [composer],
  );
  const focusComposerShortcut = renderer.focusComposerShortcut;
  const {
    isSubmitting = false,
    disabled: submitDisabled = false,
    disabledReason: submitDisabledReason,
    label: submitLabel,
    icon: submitIcon,
    title: submitTitle = "Submit (Enter)",
    isRunning = false,
    onStop,
    enter: primarySubmitAction,
    modifier: modifierSubmitAction,
  } = submission;
  const onSubmit = primarySubmitAction.run;
  const onModifierSubmit = modifierSubmitAction?.run;
  const {
    items: attachments = [],
    pendingUploads,
    isAttaching = false,
    error: attachmentError = null,
    onAttachFiles,
    onUpdate: onUpdateAttachments,
    projectId: attachmentProjectId,
  } = attachmentConfig;
  const isPointerCoarse = usePointerCoarse();
  const isCompactViewport = useIsCompactViewport();
  const blurOnPointerSubmit = isThreadLayout && isCompactViewport && isPointerCoarse;
  const isIPadOSWebKitDevice = useMemo(() => isIPadOSWebKit(), []);
  const editorEnterKeyHint = isPointerCoarse ? "enter" : "send";
  const formRef = useRef<HTMLFormElement>(null);
  // The stylesheet finds BB's composer wrapper by this mark, not by an ancestor `:has()`.
  useLayoutEffect(() => markComposerHost(formRef.current, "data-t3-composer-host"), []);
  useLayoutEffect(
    () => (isSideChat ? markComposerHost(formRef.current, "data-t3-side-chat") : undefined),
    [isSideChat],
  );
  const typeaheadMenuRef = useRef<HTMLDivElement>(null);
  const blurAfterPointerSubmitRef = useRef(false);
  useLayoutEffect(() => {
    const formElement = formRef.current;
    const scrollElement = editorScrollContainerRef.current;
    if (!formElement || !scrollElement) return;
    if (maxHeight === undefined) {
      formElement.style.removeProperty(COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY);
      return;
    }
    const readChromeHeight = () => formElement.offsetHeight - scrollElement.offsetHeight;
    const capEditor = (chromeHeight: number) => {
      formElement.style.setProperty(
        COMPOSER_EDITOR_AVAILABLE_HEIGHT_PROPERTY,
        `${maxHeight - chromeHeight}px`,
      );
    };
    capEditor(readChromeHeight());
    if (typeof ResizeObserver === "undefined") return;
    return observeSharedResize(formElement, {
      read: readChromeHeight,
      write: capEditor,
    });
  }, [maxHeight]);
  const editorRef = useRef<Editor | null>(null);
  const pasteWithoutFormattingRef = useRef(false);
  const editorScrollContainerRef = useRef<HTMLDivElement>(null);
  const revealSelectionFrameRef = useRef<number | null>(null);
  const promptActionFocusFrameRef = useRef<number | null>(null);
  const pendingFocusEndRef = useRef(false);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const valueRef = useRef(value);
  const mentionRangesRef = useRef<readonly ComposerMention[]>(mentionRanges);
  const placeholderRef = useRef(placeholder);
  const skipEditorChangeRef = useRef(false);
  const lastSyncedEditorValueRef = useRef<PromptEditorValueKey | null>(null);
  const triggerKeyRef = useRef("");
  const handleEditorKeyDownRef = useRef<
    (event: KeyboardEvent, isOriginalIPadHardwareEnter?: boolean) => boolean
  >(() => false);
  const compositionEndedAtRef = useRef(Number.NEGATIVE_INFINITY);
  const postCompositionKeyDownEvents = usePostCompositionKeyDownEvents();
  const dispatchAppCommandKey = renderer.dispatchAppCommandKey;
  const syncTriggerStateRef = useRef<(editor: Editor) => void>(() => {});
  const onAttachFilesRef = useRef(onAttachFiles);
  const attachmentNamesRef = useRef<ReadonlySet<string>>(new Set());
  const attachmentItemsRef = useRef<readonly ComposerAttachment[]>([]);
  const onUpdateAttachmentsRef = useRef(onUpdateAttachments);
  const composerKeyRef = useRef(composer.key);
  const isTypingRef = useRef(false);
  const attachmentHistoryRef = useRef(new Map<string, AttachmentHistoryEntry>());
  const setAttachmentPresenceRef = useRef<(id: string, present: boolean) => void>(() => {});
  const attachFilesWithHistoryRef = useRef<
    (files: File[], recordHistory?: (id: string, editor: Editor) => void) => void
  >(() => {});
  const dismissedTriggerRef = useRef<DismissedTriggerRange | null>(null);
  const isRestoringAppliedMentionRef = useRef(false);
  const [composerMenu, setComposerMenuState] = useState<ComposerMenuState>(null);
  const composerMenuRef = useRef<ComposerMenuState>(null);
  const mentionSearch = useComposerMentionSearch();
  const commandSearch = useComposerCommandSearch();
  const inlinePrompts = useInlinePromptNames();
  // A picked skill waiting to hear whether it is an inline prompt, and the text it takes the
  // place of. The person can go on typing meanwhile, but not send.
  const heldPickRef = useRef<{ key: string; from: number; to: number; text: string } | null>(null);
  const [isHoldingPick, setIsHoldingPick] = useState(false);
  const setHeldPick = useCallback((pick: typeof heldPickRef.current) => {
    heldPickRef.current = pick;
    setIsHoldingPick(pick !== null);
  }, []);
  const isAntigravity = composer.selection?.providerId === "acp-antigravity";
  const searchRef = useRef({
    mention: mentionSearch.search,
    command: commandSearch.search,
  });
  useEffect(() => {
    searchRef.current = {
      mention: mentionSearch.search,
      command: commandSearch.search,
    };
  });
  const setComposerMenu = useCallback(
    (next: ComposerMenuState) => {
      composerMenuRef.current = next;
      setComposerMenuState(next);
      const trigger = next?.kind === "suggestions" ? next.trigger : null;
      searchRef.current.mention(
        trigger?.kind === "mention" ? { text: trigger.query, trigger: trigger.char } : null,
      );
      searchRef.current.command(
        // Keep the entire session list available even if the query matches none of it.
        trigger?.kind === "command"
          ? {
              text:
                composer.selection?.providerId === "acp-antigravity" && trigger.char === "/"
                  ? ""
                  : trigger.query,
              trigger: trigger.char,
            }
          : null,
      );
    },
    [composer],
  );
  const activeTrigger = composerMenu?.kind === "suggestions" ? composerMenu.trigger : null;
  const mentionGroups = mentionSearch.groups;
  const antigravity = useChunk(loadAntigravityCommands, isAntigravity);
  const agyQuery =
    isAntigravity && activeTrigger?.kind === "command" && activeTrigger.char === "/"
      ? activeTrigger.query
      : null;
  // What the commands are read for, and how that read last ended.
  const commandsOf = JSON.stringify([
    composer.scope,
    composer.selection?.projectId,
    composer.selection?.providerId,
    composer.selection?.environment,
  ]);
  const [lastCommandRead, setCommandRead] = useState({ of: "", answered: false });
  let commandRead = lastCommandRead;
  if (activeTrigger?.kind === "command") {
    // bb reports `ready` during its first read too, when commands of its own match. Only a
    // skill or a plugin's command shows that the read has answered.
    const answered =
      commandSearch.status === "ready" &&
      (!commandSearch.refreshing ||
        commandSearch.groups.some(({ suggestions }) =>
          suggestions.some((item) => item.source === "skill" || item.pluginId),
        ));
    const isNews = commandRead.of !== commandsOf || (answered && !commandRead.answered);
    if (isNews && (answered || commandSearch.status === "error")) {
      commandRead = { of: commandsOf, answered };
      setCommandRead(commandRead);
    }
  }
  const isCommandReadOver = commandRead.of === commandsOf;
  const isCommandsAnswered = isCommandReadOver && commandRead.answered;
  const commandGroups = useMemo(
    () =>
      agyQuery === null
        ? commandSearch.groups
        : (antigravity.chunk?.antigravityCommands(
            commandSearch.groups,
            agyQuery,
            isCommandReadOver,
          ) ?? []),
    [agyQuery, antigravity.chunk, commandSearch.groups, isCommandReadOver],
  );
  const [expandedImageIndex, setExpandedImageIndex] = useState<number | null>(null);
  const [historySession, setHistorySession] = useState<PromptHistorySession | null>(null);
  const failedVoiceRecordings = voice?.failedRecordings ?? [];
  const {
    showVoiceActionGroup,
    renderedVoiceActionState,
    isVoiceActionPresent,
    voiceActionTransition,
    isVoiceActionVisible,
    cancelVoiceInput,
    playVoiceCompletionTransition,
  } = useVoiceActionTransition(voice);
  const composerKey = composer.key;
  const composerInputLocked = renderer.inputLocked;
  const suggestionThreadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const { suggestion: offeredPromptSuggestion, dismiss: dismissPromptSuggestion } =
    usePromptSuggestion({
      threadId: suggestionThreadId,
      isRunning,
      isSubmitting,
      inputLocked: composerInputLocked,
      isDraftEmpty: value.length === 0 && mentionRanges.length === 0,
      hasAttachments: attachments.length > 0,
      hasPendingUploads: Boolean(pendingUploads?.length),
      isVoiceActive: showVoiceActionGroup,
      isDisabled: submitDisabled,
    });
  const basePlaceholder = placeholder;
  // Suppress TipTap's CSS placeholder while our ghost-text overlay renders in the same grid cell.
  const effectivePlaceholder = offeredPromptSuggestion !== null ? "" : basePlaceholder;
  const composerLayout = "expanded" as const;
  const composerScopeKey = JSON.stringify(composer.scope);
  const uploadDraft = useCallback(
    () =>
      JSON.stringify([composerScopeKey, composerKey, attachmentProjectId, value, mentionRanges]),
    [composerScopeKey, composerKey, attachmentProjectId, value, mentionRanges],
  );
  const { queued, queue, cancel } = useUploadSend(attachmentConfig, uploadDraft, (blur) => {
    // A dismissed popup remains mounted through its exit transition.
    if (
      !composerInputLocked &&
      !formRef.current?.closest(
        '[data-t3-new-thread][data-exiting="true"], [data-state="closed"] [data-t3-new-thread]',
      )
    )
      submitNow(blur);
  });
  const decorationSources = renderer.decorationSources;
  const decorationSourcesRef = useRef(decorationSources);
  decorationSourcesRef.current = decorationSources;
  const focusScopeKey = history?.resetKey;
  const onChangeRef = useRef(onChange);
  const secretPaste = useSecretPaste({
    composer,
    editorRef,
    lastSyncedEditorValueRef,
    onChangeRef,
  });
  const secretPasteRef = useRef(secretPaste);
  secretPasteRef.current = secretPaste;
  usePromptStashShortcut({
    formRef,
    composer,
    pendingUploads,
    isAttaching,
    hasPendingSecrets: secretPaste.hasPendingSecrets,
    warnPendingSecrets: secretPaste.warnPendingSubmit,
    showError: renderer.showError,
  });

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onAttachFilesRef.current = onAttachFiles;
  }, [onAttachFiles]);

  useEffect(() => {
    attachmentItemsRef.current = attachments;
    attachmentNamesRef.current = new Set([
      ...attachments.map((attachment) => attachment.name),
      ...(pendingUploads ?? []).map((upload) => upload.file.name),
    ]);
  }, [attachments, pendingUploads]);

  useEffect(() => {
    onUpdateAttachmentsRef.current = onUpdateAttachments;
  }, [onUpdateAttachments]);

  useEffect(() => {
    composerKeyRef.current = composerKey;
  }, [composerKey]);

  const removeHistoryAttachments = useCallback(
    (entry: AttachmentHistoryEntry, attachments: readonly ComposerAttachment[]) => {
      const update = onUpdateAttachmentsRef.current;
      if (!update || attachments.length === 0) return;
      const paths = new Set(attachments.map((attachment) => attachment.path));
      entry.positions = attachments.map((attachment) =>
        attachmentItemsRef.current.findIndex((item) => item.path === attachment.path),
      );
      update((current) => current.filter((item) => !paths.has(item.path)));
    },
    [],
  );

  const restoreHistoryAttachments = useCallback(
    (entry: AttachmentHistoryEntry, attachments: readonly ComposerAttachment[]) => {
      const update = onUpdateAttachmentsRef.current;
      if (!update || attachments.length === 0) return;
      const restored = attachments
        .map((attachment, index) => ({
          attachment,
          position: entry.positions[index] ?? -1,
        }))
        .sort((left, right) => left.position - right.position);
      update((current) => {
        const next = current.filter(
          (item) => !restored.some(({ attachment }) => attachment.path === item.path),
        );
        for (const { attachment, position } of restored) {
          next.splice(position < 0 ? next.length : Math.min(position, next.length), 0, attachment);
        }
        return next;
      });
    },
    [],
  );

  const setAttachmentPresence = useCallback(
    (id: string, present: boolean) => {
      const entry = attachmentHistoryRef.current.get(id);
      if (!entry || entry.present === present || entry.draftKey !== composerKeyRef.current) return;
      cancel();
      entry.present = present;
      if (entry.attachments === null) return;
      if (present) restoreHistoryAttachments(entry, entry.attachments);
      else removeHistoryAttachments(entry, entry.attachments);
    },
    [cancel, removeHistoryAttachments, restoreHistoryAttachments],
  );

  const attachFilesWithHistory = useCallback(
    (files: File[], recordHistory?: (id: string, editor: Editor) => void) => {
      const attach = onAttachFilesRef.current;
      if (!attach || files.length === 0) return;
      const id = nanoid();
      const entry: AttachmentHistoryEntry = {
        attachments: null,
        draftKey: composerKeyRef.current,
        positions: [],
        present: true,
      };
      attachmentHistoryRef.current.set(id, entry);
      const currentEditor = editorRef.current;
      if (currentEditor && !currentEditor.isDestroyed) {
        if (recordHistory) recordHistory(id, currentEditor);
        else recordAttachmentHistory(currentEditor.view, id, true);
      }
      cancel();
      void attach(withUniqueAttachmentNames(files, attachmentNamesRef.current)).then((added) => {
        entry.attachments = added;
        if (!entry.present) removeHistoryAttachments(entry, added);
        return undefined;
      }, cancel);
    },
    [cancel, removeHistoryAttachments],
  );

  const removeAttachment = useCallback(
    (path: string) => {
      const attachment = attachmentItemsRef.current.find((item) => item.path === path);
      if (!attachment) return;
      cancel();
      const id = nanoid();
      const entry: AttachmentHistoryEntry = {
        attachments: [attachment],
        draftKey: composerKeyRef.current,
        positions: [],
        present: false,
      };
      attachmentHistoryRef.current.set(id, entry);
      removeHistoryAttachments(entry, [attachment]);
      const currentEditor = editorRef.current;
      if (currentEditor && !currentEditor.isDestroyed) {
        recordAttachmentHistory(currentEditor.view, id, false);
      }
    },
    [cancel, removeHistoryAttachments],
  );

  useEffect(() => {
    setAttachmentPresenceRef.current = setAttachmentPresence;
    attachFilesWithHistoryRef.current = attachFilesWithHistory;
  }, [attachFilesWithHistory, setAttachmentPresence]);

  const revealEditorSelection = useCallback(() => {
    const currentEditor = editorRef.current;
    const scrollContainer = editorScrollContainerRef.current;
    if (!currentEditor || currentEditor.isDestroyed || !scrollContainer) return;

    revealPromptEditorSelection({
      editor: currentEditor,
      scrollContainer,
    });
  }, []);

  const scheduleRevealEditorSelection = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      revealEditorSelection();
      return;
    }

    if (revealSelectionFrameRef.current !== null) {
      cancelAnimationFrame(revealSelectionFrameRef.current);
    }

    revealSelectionFrameRef.current = requestAnimationFrame(() => {
      revealSelectionFrameRef.current = null;
      revealEditorSelection();
    });
  }, [revealEditorSelection]);

  useEffect(() => {
    return () => {
      if (revealSelectionFrameRef.current === null) return;
      cancelAnimationFrame(revealSelectionFrameRef.current);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (promptActionFocusFrameRef.current === null) return;
      cancelAnimationFrame(promptActionFocusFrameRef.current);
    };
  }, []);

  const triggers = useMemo<TypeaheadTrigger[]>(() => {
    const mentionTriggers = mentionTriggerChars.map((char) => ({
      char,
      kind: "mention" as const,
    }));
    if (commandTriggerChars.length === 0) {
      return mentionTriggers;
    }
    return [
      ...mentionTriggers,
      ...commandTriggerChars.map((char) => ({
        char,
        kind: "command" as const,
      })),
    ];
  }, [commandTriggerChars, mentionTriggerChars]);

  const dismissComposerMenu = useCallback(
    (restoreFocus = false) => {
      const current = composerMenuRef.current;
      triggerKeyRef.current = "";
      if (current?.kind === "suggestions") {
        dismissedTriggerRef.current = {
          start: current.trigger.from,
          end: current.trigger.to,
          hasLeftRange: false,
          reopenBeforeOffset: null,
        };
      }
      setComposerMenu(current?.kind === "plugin" ? { ...current, open: false } : null);
      const currentEditor = editorRef.current;
      if (restoreFocus && currentEditor && !currentEditor.isDestroyed && !currentEditor.isFocused)
        currentEditor.commands.focus();
    },
    [setComposerMenu],
  );

  const dismissUnmatchedMention = useCallback(() => {
    const current = composerMenuRef.current;
    if (current?.kind !== "suggestions") return;
    triggerKeyRef.current = "";
    dismissedTriggerRef.current = {
      start: current.trigger.from,
      end: current.trigger.to,
      hasLeftRange: false,
      reopenBeforeOffset: current.trigger.to - current.trigger.from,
    };
    setComposerMenu(null);
  }, [setComposerMenu]);

  const syncTriggerState = useCallback(
    (editor: Editor) => {
      if (composerMenuRef.current?.kind === "plugin" && composerMenuRef.current.open) return;
      const result = computeNextTriggerState(
        editor,
        triggers,
        dismissedTriggerRef.current,
        isRestoringAppliedMentionRef.current,
        triggerKeyRef.current,
        composerMenuRef.current,
      );
      dismissedTriggerRef.current = result.nextDismissed;
      if (result.triggerKeyChanged) {
        triggerKeyRef.current = result.nextTriggerKey;
      }
      setComposerMenu(result.nextMenu);
    },
    [setComposerMenu, triggers],
  );

  useEffect(() => {
    syncTriggerStateRef.current = syncTriggerState;
  }, [syncTriggerState]);

  const editorExtensions = useMemo(
    () => [
      ...promptEditorExtensions({
        getPlaceholder: () => placeholderRef.current,
        getDecorationSources: () => decorationSourcesRef.current,
      }),
      createPromptThreadLinkPasteExtension({
        parseLink: (url) => rendererRef.current.threadLinks.parse(url),
        getCachedThread: (threadId) => rendererRef.current.threadLinks.cached(threadId),
        resolveThreads: (threadIds, signal, onBatch) =>
          rendererRef.current.threadLinks.resolve(threadIds, signal, onBatch),
      }),
      AttachmentHistory.configure({
        onChange: (id, present) => setAttachmentPresenceRef.current(id, present),
      }),
    ],
    [],
  );

  const initialEditorContent = useMemo(() => {
    const initialValue: PromptEditorValueKey = {
      text: value,
      mentions: mentionRanges,
    };
    return {
      value: initialValue,
      content: promptEditorContentFromValue(initialValue),
    };
    // oxlint-disable-next-line react/exhaustive-deps -- value/mentionRanges are read once per editor instance on purpose (see above).
  }, []);

  const editor = useEditor(
    {
      extensions: editorExtensions,
      content: initialEditorContent.content,
      immediatelyRender: false,
      editorProps: {
        attributes: {
          "aria-label": basePlaceholder,
          "data-placeholder": effectivePlaceholder,
          ...(modifierSubmitAction
            ? {
                "aria-keyshortcuts": modifierSubmitAction.shortcut.ariaKeyshortcuts,
              }
            : {}),
          autocomplete: "off",
          class: cn(
            "min-h-full whitespace-pre-wrap break-words outline-none",
            "placeholder:select-none placeholder:text-subtle-foreground",
          ),
          enterkeyhint: editorEnterKeyHint,
          ...(id ? { id } : {}),
          role: "textbox",
        },
        transformCopied: (slice, view) => promptEditorCopiedSlice(slice, view.state.selection),
        clipboardTextSerializer: (slice, view) =>
          promptEditorClipboardTextFromSlice(slice, view.state.schema),
        handleDOMEvents: {
          auxclick: (_view, event) => {
            return suppressPromptEditorAnchorActivation(event);
          },
          focus: () => {
            if (composerMenuRef.current?.kind === "plugin") dismissComposerMenu();
            return false;
          },
          blur: () => {
            pasteWithoutFormattingRef.current = false;
            if (composerMenuRef.current?.kind === "suggestions") dismissComposerMenu();
            if (dismissedTriggerRef.current) {
              dismissedTriggerRef.current = {
                ...dismissedTriggerRef.current,
                hasLeftRange: true,
              };
            }
            return false;
          },
          cut: () => {
            runAfterClipboardCut(() => {
              const currentEditor = editorRef.current;
              if (!currentEditor || currentEditor.isDestroyed) return;
              removeEmptyBlockquotes(currentEditor);
            });
            return false;
          },
          compositionend: (_view, event) => {
            if (!_view.composing) return false;
            compositionEndedAtRef.current = event.timeStamp;
            return false;
          },
          keydown: (_view, event) => {
            pasteWithoutFormattingRef.current =
              (event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "v";
            if (
              !_view.editable ||
              !isIPadOSWebKitDevice ||
              !isIPadHardwareEnterCandidate(event) ||
              _view.composing ||
              isImeComposing(event)
            ) {
              return false;
            }

            if (
              Math.abs(event.timeStamp - compositionEndedAtRef.current) <
              SAFARI_POST_COMPOSITION_KEYDOWN_WINDOW_MS
            ) {
              compositionEndedAtRef.current = Number.NEGATIVE_INFINITY;
              postCompositionKeyDownEvents.add(event);
              return false;
            }

            return handleEditorKeyDownRef.current(event, true);
          },
          keyup: () => {
            pasteWithoutFormattingRef.current = false;
            return false;
          },
          click: (_view, event) => {
            return suppressPromptEditorAnchorActivation(event);
          },
        },
        handleClick: () => {
          const currentEditor = editorRef.current;
          if (!currentEditor) return false;
          syncTriggerStateRef.current(currentEditor);
          return false;
        },
        handleKeyDown: (_view, event) => {
          return handleEditorKeyDownRef.current(event);
        },
        // Only the keyboard gets here. Its edit follows at once, or never.
        handleTextInput: () => {
          isTypingRef.current = true;
          queueMicrotask(() => (isTypingRef.current = false));
          return false;
        },
        handlePaste: (view, event, slice) => {
          if (
            secretPasteRef.current.handlePaste(event, {
              skip: pasteWithoutFormattingRef.current,
              readCopiedMessage: (html) => rendererRef.current.clipboard.readMessage(html),
            })
          ) {
            pasteWithoutFormattingRef.current = false;
            return true;
          }
          return handlePromptEditorPaste(
            {
              editorRef,
              pasteWithoutFormattingRef,
              onAttachFilesRef,
              attachFilesWithHistoryRef,
              lastSyncedEditorValueRef,
              onChangeRef,
              promptActions,
              parseLink: (url) => rendererRef.current.threadLinks.parse(url),
              readCopiedMessage: (html) => rendererRef.current.clipboard.readMessage(html),
              readCopiedMessageImage: (imageUrl, signal) =>
                rendererRef.current.clipboard.readMessageImage(imageUrl, signal),
              showError: (message) => rendererRef.current.showError(message),
            },
            view,
            event,
            slice,
          );
        },
      },
      onCreate({ editor: createdEditor }) {
        editorRef.current = createdEditor;
        lastSyncedEditorValueRef.current = initialEditorContent.value;
      },
      onSelectionUpdate({ editor: updatedEditor, transaction }) {
        if (transaction.docChanged) return;
        syncTriggerStateRef.current(updatedEditor);
        scheduleRevealEditorSelection();
      },
      onUpdate({ editor: updatedEditor, transaction }) {
        const heldPick = heldPickRef.current;
        if (heldPick) {
          heldPick.from = transaction.mapping.map(heldPick.from, 1);
          heldPick.to = transaction.mapping.map(heldPick.to, -1);
        }
        if (skipEditorChangeRef.current) return;
        // Our pill insertion is skipped above. A fresh edit can arrive before
        // the focus frame and must be able to start the next mention.
        if (transaction.docChanged) isRestoringAppliedMentionRef.current = false;
        const dismissedTrigger = dismissedTriggerRef.current;
        if (dismissedTrigger !== null && transaction.docChanged) {
          const mappedStart = transaction.mapping.mapResult(dismissedTrigger.start, 1);
          dismissedTriggerRef.current = mappedStart.deleted
            ? null
            : {
                ...dismissedTrigger,
                start: mappedStart.pos,
                end: transaction.mapping.map(dismissedTrigger.end, -1),
              };
        }
        const nextValue = promptEditorValueFromDoc(updatedEditor.state.doc);
        const previous = lastSyncedEditorValueRef.current?.text ?? "";
        lastSyncedEditorValueRef.current = nextValue;
        noteEdit(composerKeyRef.current, previous, nextValue.text, isTypingRef.current);
        onChangeRef.current(nextValue.text, nextValue.mentions);
        syncTriggerStateRef.current(updatedEditor);
        if (transaction.getMeta("uiEvent") !== undefined) {
          scheduleRevealEditorSelection();
        }
      },
    },
    [],
  );

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const editable = !composerInputLocked && !showVoiceActionGroup;
    if (editor.isEditable !== editable) editor.setEditable(editable);
    editor.view.dom.tabIndex = editable ? 0 : -1;
    if (editable) {
      editor.view.dom.removeAttribute("aria-readonly");
    } else {
      editor.view.dom.setAttribute("aria-readonly", "true");
    }
  }, [composerInputLocked, editor, showVoiceActionGroup]);

  useEffect(() => {
    editorRef.current = editor;
    return () => {
      editorRef.current = null;
    };
  }, [editor]);

  useLayoutEffect(() => {
    if (editor) cancelPromptThreadLinkPaste(editor);
  }, [editor, composerScopeKey, composerKey, focusScopeKey]);

  useLayoutEffect(() => {
    if (editor && (isSubmitting || composerInputLocked)) {
      cancelPromptThreadLinkPaste(editor);
    }
  }, [editor, isSubmitting, composerInputLocked]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    refreshPromptDecorations(editor);
  }, [composerScopeKey, decorationSources, editor]);

  useLayoutEffect(() => {
    if (!pendingFocusEndRef.current) return;

    if (isPointerCoarse) {
      pendingFocusEndRef.current = false;
      return;
    }
    if (!editor) return;
    pendingFocusEndRef.current = false;
    focusEditorAtEnd(editor);
    scheduleRevealEditorSelection();
  }, [editor, isPointerCoarse, scheduleRevealEditorSelection]);

  useLayoutEffect(() => {
    placeholderRef.current = effectivePlaceholder;
    if (!editor) return;

    editor.view.dom.setAttribute("aria-label", basePlaceholder);
    editor.view.dom.setAttribute("data-placeholder", effectivePlaceholder);
    editor.view.dom.setAttribute("enterkeyhint", editorEnterKeyHint);
    editor.view.dispatch(editor.state.tr);
  }, [basePlaceholder, editor, editorEnterKeyHint, effectivePlaceholder]);

  const popupEditor = useContext(PopupEditor);
  useLayoutEffect(() => {
    if (!editor || !popupEditor || popupEditor === "passive") return;
    popupEditor.current = editor.view.dom;
    focusEditorAtEnd(editor);
    return () => {
      popupEditor.current = null;
    };
  }, [editor, popupEditor]);

  useEffect(() => {
    // The Side chats tab asks for focus itself, when the user opens or starts a chat.
    if (!editor || isSideChat) return;
    if (scopeKind === "thread" && isInOpenedSideChat(formRef.current)) return;
    if (!autoFocus) {
      if (editor.view.dom.contains(document.activeElement)) {
        blurPromptEditor(editor);
      }
      return;
    }
    if (isPointerCoarse || popupEditor) return;

    const focusEditor = () => {
      if (editor.isDestroyed) return;
      if (document.activeElement?.closest("[data-sidebar-rename-editor]")) return;
      focusEditorAtEnd(editor);
      scheduleRevealEditorSelection();
    };

    if (typeof window.requestAnimationFrame !== "function") {
      focusEditor();
      return;
    }

    const handle = window.requestAnimationFrame(focusEditor);
    return () => window.cancelAnimationFrame(handle);
  }, [
    popupEditor,
    autoFocus,
    isSideChat,
    scopeKind,
    editor,
    focusScopeKey,
    scheduleRevealEditorSelection,
    isPointerCoarse,
  ]);

  useEffect(() => {
    mentionRangesRef.current = mentionRanges;
  }, [mentionRanges]);

  useEffect(() => {
    valueRef.current = value;
  }, [value]);

  useLayoutEffect(() => {
    if (!editor) return;
    const nextValue = {
      text: value,
      mentions: mentionRanges,
    };
    if (arePromptEditorValuesEqual(lastSyncedEditorValueRef.current, nextValue)) {
      return;
    }

    dismissedTriggerRef.current = null;
    triggerKeyRef.current = "";

    try {
      skipEditorChangeRef.current = true;
      cancelPromptThreadLinkPaste(editor);
      editor.commands.setContent(promptEditorContentFromValue(nextValue));
      lastSyncedEditorValueRef.current = nextValue;
    } finally {
      skipEditorChangeRef.current = false;
    }
    syncTriggerState(editor);
    scheduleRevealEditorSelection();
  }, [editor, mentionRanges, scheduleRevealEditorSelection, syncTriggerState, value]);

  useLayoutEffect(() => {
    scheduleRevealEditorSelection();
  }, [minHeight, scheduleRevealEditorSelection]);
  // On touch screens the on-screen keyboard shrinks the editor's cap while it has focus;
  // keep the caret in the smaller box.
  useEffect(() => {
    const scrollElement = editorScrollContainerRef.current;
    if (!isPointerCoarse || !scrollElement) return;
    let lastHeight: number | undefined;
    return observeSharedResize(scrollElement, {
      read: (entry) => (entry ? observedBorderBoxBlockSize(entry) : undefined),
      write: (height) => {
        if (height === undefined) return;
        const shrank = lastHeight !== undefined && height < lastHeight;
        lastHeight = height;
        if (shrank && scrollElement.contains(document.activeElement)) {
          scheduleRevealEditorSelection();
        }
      },
    });
  }, [isPointerCoarse, scheduleRevealEditorSelection]);

  useEffect(() => {
    setHistorySession(null);
  }, [history?.resetKey]);

  // The session ends when BB changes the entry under it or the recalled draft is edited.
  useEffect(() => {
    if (historySession === null) return;
    const entry = history?.entries[historySession.index];
    const intact =
      history !== undefined &&
      entry !== undefined &&
      areDraftsEqual(entry, historySession.recalled) &&
      areDraftsEqual(history.currentDraft, historySession.recalled);
    if (!intact) setHistorySession(null);
  }, [history, historySession]);

  const trimmedValue = value.trim();
  const hasAttachments = attachments.length > 0;
  const hasSubmittableInput = trimmedValue.length > 0 || hasAttachments;

  const activeMentionQuery = activeTrigger?.kind === "mention" ? activeTrigger.query.trim() : "";
  const isDefaultMentionTrigger =
    activeTrigger?.kind === "mention" && activeTrigger.char === DEFAULT_MENTION_TRIGGER;
  const composerMentionGroups = useMemo(() => {
    const attached = isDefaultMentionTrigger
      ? attachmentMentionGroup(attachments, activeMentionQuery)
      : null;
    return attached === null ? mentionGroups : [attached, ...mentionGroups];
  }, [activeMentionQuery, attachments, isDefaultMentionTrigger, mentionGroups]);
  const menuView = activeTrigger
    ? JSON.stringify([activeTrigger.char, activeTrigger.from, activeTrigger.query])
    : "";
  const isChunkFailed = agyQuery !== null && antigravity.isFailed;
  const isCommandLoading =
    (commandSearch.refreshing && !isCommandsAnswered) ||
    (agyQuery !== null && !antigravity.chunk && !isChunkFailed);
  const heldCommands = useHeldRows(
    activeTrigger?.kind === "command" ? menuView : "",
    commandGroups,
    { holdOrder: true, settled: commandSearch.status === "error" || isCommandsAnswered },
  );
  // bb ranks mentions as each source answers, and shows the last query's until the first does.
  const heldMentions = useHeldRows(
    activeTrigger?.kind === "mention" ? menuView : "",
    composerMentionGroups,
    {
      holdOrder: false,
      settled:
        mentionSearch.status === "error" ||
        (mentionSearch.status === "ready" && !mentionSearch.refreshing),
    },
  );
  const {
    rows: activeSuggestions,
    index: selectedIndex,
    setHighlight,
  } = activeTrigger?.kind === "command" ? heldCommands : heldMentions;
  const { isUnmatchedMultiwordMention, showTypeaheadMenu, typeaheadMenuState } =
    deriveTypeaheadDisplay({
      composerMenu,
      activeTrigger,
      activeMentionQuery,
      activeSuggestions,
      mentionGroups: heldMentions.groups,
      mentionStatus: mentionSearch.status,
      mentionRefreshing: mentionSearch.refreshing,
      commandGroups: heldCommands.groups,
      commandStatus: isChunkFailed && !isCommandLoading ? "error" : commandSearch.status,
      commandLoading: isCommandLoading,
      commandRefreshing:
        commandSearch.refreshing || (isHoldingPick && commandSearch.status === "ready"),
      showVoiceActionGroup,
    });
  // bb reads again when a search starts over, which takes a render without one.
  const retryChunk = antigravity.retry;
  const retrySearch = useCallback(() => {
    retryChunk();
    flushSync(() => {
      searchRef.current.mention(null);
      searchRef.current.command(null);
    });
    setComposerMenu(composerMenuRef.current);
  }, [retryChunk, setComposerMenu]);

  useEffect(() => {
    if (isUnmatchedMultiwordMention) dismissUnmatchedMention();
  }, [dismissUnmatchedMention, isUnmatchedMultiwordMention]);

  useTypeaheadMenuMaxHeight(typeaheadMenuRef, showTypeaheadMenu && mentionMenuPlacement === "top");

  // The editor keeps focus while the `/`, `@` and `#` menu is open, so it names the menu and its
  // highlighted row the way the model picker's search box does.
  const typeaheadListboxId = useId();
  const typeaheadHasResults =
    showTypeaheadMenu &&
    composerMenu?.kind !== "plugin" &&
    typeaheadMenuState.state.kind === "results" &&
    activeSuggestions.length > 0;
  const typeaheadActiveOptionId =
    typeaheadHasResults && selectedIndex >= 0
      ? typeaheadOptionId(typeaheadListboxId, selectedIndex)
      : null;
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    dom.setAttribute("aria-autocomplete", "list");
    if (typeaheadHasResults) {
      dom.setAttribute("aria-controls", typeaheadListboxId);
    } else {
      dom.removeAttribute("aria-controls");
    }
    if (typeaheadActiveOptionId === null) {
      dom.removeAttribute("aria-activedescendant");
    } else {
      dom.setAttribute("aria-activedescendant", typeaheadActiveOptionId);
    }
  }, [editor, typeaheadActiveOptionId, typeaheadHasResults, typeaheadListboxId]);

  const contributions = useComposerContributions();
  const popups = contributions.popups;
  const popupContribution =
    composerMenu?.kind === "plugin"
      ? (popups.find((popup) => popup.key === composerMenu.key) ?? null)
      : null;
  const popupOpen =
    composerMenu?.kind === "plugin" && composerMenu.open && popupContribution !== null;
  const composerMenuOpen = popupOpen || showTypeaheadMenu;

  const finishApply = useCallback(
    (appliedEditor: Editor) => {
      const nextValue = promptEditorValueFromDoc(appliedEditor.state.doc);
      lastSyncedEditorValueRef.current = nextValue;
      onChangeRef.current(nextValue.text, nextValue.mentions);

      requestAnimationFrame(() => {
        const nextEditor = editorRef.current;
        isRestoringAppliedMentionRef.current = false;
        if (!nextEditor || nextEditor.isDestroyed) return;
        nextEditor.commands.focus();
        syncTriggerState(nextEditor);
        scheduleRevealEditorSelection();
      });
    },
    [scheduleRevealEditorSelection, syncTriggerState],
  );

  const insertPromptMentionPill = useCallback(
    ({
      editor: targetEditor,
      range,
      pills,
      trailingText,
      dismissedTrigger,
      caretIsElsewhere = false,
    }: {
      editor: Editor;
      range: { from: number; to: number };
      pills: readonly { mention: MentionTarget; serializedText: string }[];
      trailingText: string;
      dismissedTrigger: DismissedTriggerRange | null;
      /** The person has moved on, so the caret and focus stay where they are. */
      caretIsElsewhere?: boolean;
    }) => {
      const content = [
        ...pills.flatMap(({ mention, serializedText }, index) => [
          ...(index > 0 ? [{ type: "text", text: " " }] : []),
          {
            type: "mention",
            attrs: {
              mention,
              serializedText,
            } satisfies PromptEditorMentionAttrs,
          },
        ]),
        ...(trailingText ? [{ type: "text", text: trailingText }] : []),
      ];
      if (caretIsElsewhere) {
        targetEditor.commands.insertContentAt(range, content, { updateSelection: false });
        return;
      }
      triggerKeyRef.current = "";
      dismissedTriggerRef.current = dismissedTrigger;
      isRestoringAppliedMentionRef.current = true;
      setComposerMenu(null);

      try {
        skipEditorChangeRef.current = true;
        targetEditor.chain().focus().deleteRange(range).insertContent(content).run();
      } finally {
        skipEditorChangeRef.current = false;
      }
      finishApply(targetEditor);
    },
    [finishApply, setComposerMenu],
  );

  const insertDroppedThreads = useCallback(
    (threads: readonly ExperimentalDroppedThreadMention[], x: number, y: number) => {
      const currentEditor = editorRef.current;
      if (!currentEditor || currentEditor.isDestroyed || threads.length === 0) return;
      const position =
        currentEditor.view.posAtCoords({ left: x, top: y })?.pos ??
        currentEditor.state.selection.to;
      insertPromptMentionPill({
        editor: currentEditor,
        range: { from: position, to: position },
        pills: threads.map((thread) => ({
          mention: {
            kind: "thread",
            threadId: thread.threadId,
            label: thread.label,
          },
          serializedText: `@thread:${thread.threadId}`,
        })),
        trailingText: mentionPillTrailingText(currentEditor.state.doc, position),
        dismissedTrigger: null,
      });
    },
    [insertPromptMentionPill],
  );

  const applyMentionSuggestion = useCallback(
    (item: MenuMentionSuggestion) => {
      const currentEditor = editorRef.current;
      if (!currentEditor || activeTrigger?.kind !== "mention") return;

      const replacement = item.text.trim();
      const trailingText = mentionPillTrailingText(currentEditor.state.doc, activeTrigger.to);
      insertPromptMentionPill({
        editor: currentEditor,
        range: { from: activeTrigger.from, to: activeTrigger.to },
        pills: [
          {
            mention: item.mention,
            serializedText: replacement.startsWith(activeTrigger.char)
              ? replacement
              : `${activeTrigger.char}${replacement}`,
          },
        ],
        trailingText,
        dismissedTrigger: {
          start: activeTrigger.from,
          end: pillDismissedRangeEnd({ triggerPosition: activeTrigger.from, trailingText }),
          hasLeftRange: false,
          reopenBeforeOffset: null,
        },
      });
    },
    [activeTrigger, insertPromptMentionPill],
  );

  const insertCommand = useCallback(
    (
      item: ExperimentalComposerCommandSuggestion,
      char: "/" | "$",
      range: { from: number; to: number },
      names: ReadonlySet<string>,
      caretIsElsewhere?: boolean,
    ) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;
      const trailingText = isBuiltinHandoff(item, char)
        ? ""
        : mentionPillTrailingText(currentEditor.state.doc, range.to);
      // An inline prompt's text must not read as a command: a leading `/name` would still make
      // Claude load the skill, sending the prompt twice.
      const inlinePrompt = inlinePromptMentionTarget(item, names);
      insertPromptMentionPill({
        editor: currentEditor,
        range,
        pills: [
          inlinePrompt
            ? { mention: inlinePrompt, serializedText: `@${item.name}` }
            : {
                mention: commandMentionTarget(item, char),
                serializedText: `${char}${item.name}`,
              },
        ],
        trailingText,
        dismissedTrigger: {
          start: range.from,
          end: pillDismissedRangeEnd({
            triggerPosition: range.from,
            trailingText,
          }),
          hasLeftRange: false,
          reopenBeforeOffset: null,
        },
        caretIsElsewhere,
      });
    },
    [insertPromptMentionPill],
  );

  const applyCommandSuggestion = useCallback(
    async (item: ExperimentalComposerCommandSuggestion) => {
      const currentEditor = editorRef.current;
      if (!currentEditor || activeTrigger?.kind !== "command") return;
      const { char, from, to } = activeTrigger;
      const range = { from, to };
      if (inlinePrompts.names || !mayBeInlinePrompt(item)) {
        setHeldPick(null);
        insertCommand(item, char, range, inlinePrompts.names ?? new Set());
        return;
      }

      const textAt = (at: typeof range) =>
        currentEditor.state.doc.textBetween(
          at.from,
          Math.min(at.to, currentEditor.state.doc.content.size),
        );
      const pick = { ...range, key: composerKeyRef.current, text: textAt(range) };
      setHeldPick(pick);
      const names = await inlinePrompts.read().catch(() => null);
      if (heldPickRef.current !== pick) return;
      setHeldPick(null);
      if (names === null) {
        rendererRef.current.showError(
          "Could not load your inline prompts. Pick it again to try again.",
        );
        return;
      }
      if (currentEditor.isDestroyed || pick.key !== composerKeyRef.current) return;
      if (textAt(pick) !== pick.text) return;
      const { from: start, to: end } = currentEditor.state.selection;
      const isCaretThere = currentEditor.isFocused && start >= pick.from && end <= pick.to;
      insertCommand(item, char, pick, names, !isCaretThere);
    },
    [activeTrigger, inlinePrompts, insertCommand, setHeldPick],
  );

  const applyTrigger = useCallback(
    (item: TypeaheadSuggestion) => {
      if (item.kind === "command") {
        void applyCommandSuggestion(item);
        return;
      }
      applyMentionSuggestion(item);
    },
    [applyCommandSuggestion, applyMentionSuggestion],
  );

  const closeSuggestions = useCallback(() => {
    setHeldPick(null);
    dismissComposerMenu(true);
  }, [dismissComposerMenu, setHeldPick]);

  const handleComposerMenuKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      if (!composerMenuOpen || event.defaultPrevented) return false;
      if (isNonImeKey(event, "Escape")) {
        event.preventDefault();
        event.stopPropagation();
        closeSuggestions();
        return true;
      }
      if (popupOpen && isNonImeKey(event, "Enter") && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        return true;
      }
      return false;
    },
    [closeSuggestions, composerMenuOpen, popupOpen],
  );

  const openPopupForPlugin = useCallback(
    (pluginId: string, popupId: string) => {
      const contribution = popups.find(
        (popup) => popup.pluginId === pluginId && popup.popup.id === popupId,
      );
      if (!contribution) return false;
      dismissComposerMenu();
      setComposerMenu({ kind: "plugin", key: contribution.key, open: true });
      return true;
    },
    [dismissComposerMenu, popups, setComposerMenu],
  );

  const closePopupForPlugin = useCallback(
    (pluginId: string) => {
      const current = composerMenuRef.current;
      if (
        current?.kind !== "plugin" ||
        !current.open ||
        !popups.some((popup) => popup.key === current.key && popup.pluginId === pluginId)
      )
        return false;
      dismissComposerMenu(true);
      return true;
    },
    [dismissComposerMenu, popups],
  );

  const focusEnd = useCallback(() => {
    if (isPointerCoarse) {
      pendingFocusEndRef.current = false;
      return;
    }
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.isDestroyed) {
      pendingFocusEndRef.current = true;
      return;
    }
    pendingFocusEndRef.current = false;
    focusEditorAtEnd(currentEditor);
    scheduleRevealEditorSelection();
  }, [isPointerCoarse, scheduleRevealEditorSelection]);

  const insertTextAtCursor = useCallback(
    (rawText: string) => {
      const normalizedText = rawText.replace(/\s+/g, " ").trim();
      if (normalizedText.length === 0) return;

      const currentEditor = editorRef.current;
      const currentValue = valueRef.current;
      if (!currentEditor) {
        const nextValue =
          currentValue.length === 0 || /\s$/.test(currentValue)
            ? `${currentValue}${normalizedText}`
            : `${currentValue} ${normalizedText}`;
        onChangeRef.current(nextValue, [...mentionRangesRef.current]);
        return;
      }

      const selection = currentEditor.state.selection;
      const before = currentEditor.state.doc.textBetween(0, selection.from, "\n", "\n");
      const after = currentEditor.state.doc.textBetween(
        selection.to,
        currentEditor.state.doc.content.size,
        "\n",
        "\n",
      );
      const needsLeadingWhitespace = before.length > 0 && !/\s$/.test(before);
      const needsTrailingWhitespace = after.length > 0 && !/^\s/.test(after);
      const insertedText = `${needsLeadingWhitespace ? " " : ""}${normalizedText}${needsTrailingWhitespace ? " " : ""}`;

      const insertion = currentEditor.chain();
      if (!isPointerCoarse) insertion.focus();
      insertion.insertContent(insertedText).run();
      if (!isPointerCoarse) scheduleRevealEditorSelection();
    },
    [isPointerCoarse, scheduleRevealEditorSelection],
  );

  const focusAfterPromptAction = useCallback(
    (currentEditor: Editor, position?: "end") => {
      const focusEditor = () => {
        promptActionFocusFrameRef.current = null;
        if (currentEditor.isDestroyed) return;
        currentEditor.commands.focus(position);
        syncTriggerState(currentEditor);
        scheduleRevealEditorSelection();
      };

      if (typeof requestAnimationFrame !== "function") {
        focusEditor();
        return;
      }

      if (promptActionFocusFrameRef.current !== null) {
        cancelAnimationFrame(promptActionFocusFrameRef.current);
      }
      promptActionFocusFrameRef.current = requestAnimationFrame(focusEditor);
    },
    [scheduleRevealEditorSelection, syncTriggerState],
  );

  const applyPromptAction = useCallback(
    (action: PromptBoxAction) => {
      if (action.text.length === 0) return;
      const currentEditor = editorRef.current;
      const commandAction = promptActionCommandFromAction(action);

      if (commandAction) {
        const next = withLeadingCommand(
          { text: valueRef.current, mentions: mentionRangesRef.current },
          commandAction,
        );
        onChangeRef.current(next.text, next.mentions);
        if (currentEditor && !currentEditor.isDestroyed) {
          focusAfterPromptAction(currentEditor, "end");
        }
        return;
      }

      if (!currentEditor || currentEditor.isDestroyed) {
        const currentValue = valueRef.current;
        if (currentValue.endsWith(action.text)) return;
        onChangeRef.current(`${currentValue}${action.text}`, [...mentionRangesRef.current]);
        return;
      }

      const insertionRange = skillsTriggerInsertionRange(currentEditor, action, triggers);
      if (insertionRange === null) {
        focusAfterPromptAction(currentEditor);
        return;
      }

      triggerKeyRef.current = "";
      dismissedTriggerRef.current = null;
      currentEditor
        .chain()
        .focus()
        .deleteRange({ from: insertionRange.from, to: insertionRange.to })
        .insertContent(action.text)
        .run();
      finishApply(currentEditor);
    },
    [finishApply, focusAfterPromptAction, triggers],
  );

  const getTextBeforeCursor = useCallback((): string | undefined => {
    const currentValue = valueRef.current;
    const currentEditor = editorRef.current;
    if (!currentEditor) {
      const trimmed = currentValue.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    const beforeCursor = currentEditor.state.doc
      .textBetween(0, currentEditor.state.selection.from, "\n", "\n")
      .trim();
    return beforeCursor.length > 0 ? beforeCursor : undefined;
  }, []);

  const voiceSubmitBaselineRef = useRef<string | null>(null);
  const sendVoiceTranscript = useCallback(
    (text: string) => {
      voiceSubmitBaselineRef.current = valueRef.current;
      insertTextAtCursor(text);
    },
    [insertTextAtCursor],
  );

  const composerVoice = useMemo(
    () => ({
      textBeforeCursor: () => getTextBeforeCursor() ?? null,
      deliverTranscript: (text: string, delivery: "insert" | "send") => {
        if (delivery === "send") sendVoiceTranscript(text);
        else insertTextAtCursor(text);
      },
      playCompletionTransition: playVoiceCompletionTransition,
    }),
    [getTextBeforeCursor, insertTextAtCursor, sendVoiceTranscript, playVoiceCompletionTransition],
  );

  const submitContext = {
    hasSubmittableInput,
    isAttaching,
    isSubmitting,
    voiceActive: showVoiceActionGroup,
    disabled: submitDisabled || secretPaste.hasPendingSecrets,
  };
  const canPrimarySubmit = canRunAction(primarySubmitAction, submitContext);
  const canQueue = Boolean(
    pendingUploads?.length &&
    !attachmentError &&
    !isSubmitting &&
    !showVoiceActionGroup &&
    !composerInputLocked &&
    !secretPaste.hasPendingSecrets,
  );
  const canSubmit = canQueue || (hasSubmittableInput && canPrimarySubmit);
  const canSubmitVoiceTranscript =
    hasSubmittableInput && canRunAction(primarySubmitAction, submitContext, { allowVoice: true });
  const canModifierSubmit =
    modifierSubmitAction !== null && canRunAction(modifierSubmitAction, submitContext);
  // bb computes run, submit and upload state itself since 0.51; the box reports only its layout.
  const composerEditorState = useMemo<ExperimentalComposerEditorState>(
    () => ({ layout: composerLayout }),
    [composerLayout],
  );
  const insertAtCursorForPlugin = useCallback(
    (draft: ComposerDraft, block: boolean) => {
      const currentEditor = editorRef.current;
      if (!currentEditor || currentEditor.isDestroyed) return false;
      const value = { text: draft.text, mentions: [...draft.mentions] };
      const insertion = currentEditor.chain();
      if (!isPointerCoarse) insertion.focus();
      insertion
        .insertContent(
          block ? promptEditorContentFromValue(value) : promptEditorInlineContentFromValue(value),
        )
        .run();
      if (!isPointerCoarse) scheduleRevealEditorSelection();
      return true;
    },
    [isPointerCoarse, scheduleRevealEditorSelection],
  );
  const composerEditor = useMemo<ExperimentalComposerEditor>(
    () => ({
      state: composerEditorState,
      insertAtCursor: insertAtCursorForPlugin,
      focus: () => {
        const currentEditor = editorRef.current;
        if (!currentEditor || currentEditor.isDestroyed) return false;
        if (!currentEditor.isEditable) return false;
        currentEditor.view.focus();
        return true;
      },
      acceptsThreadDrop: () => {
        const currentEditor = editorRef.current;
        return currentEditor !== null && !currentEditor.isDestroyed && currentEditor.isEditable;
      },
      insertDroppedThreads,
      focusEnd,
      voice: composerVoice,
      openPopup: openPopupForPlugin,
      closePopup: closePopupForPlugin,
      isPopupOpen: () => {
        const current = composerMenuRef.current;
        return (
          current?.kind === "plugin" &&
          current.open &&
          popups.some((popup) => popup.key === current.key)
        );
      },
    }),
    [
      composerEditorState,
      insertAtCursorForPlugin,
      insertDroppedThreads,
      focusEnd,
      composerVoice,
      openPopupForPlugin,
      closePopupForPlugin,
      popups,
    ],
  );
  const showStop = Boolean(
    isRunning && onStop && !canSubmit && !isAttaching && !showVoiceActionGroup,
  );
  const canStartVoiceInput = voice !== undefined && voice.isSupported && !isSubmitting;
  const showVoiceAsPrimaryAction =
    isPointerCoarse && !isAttaching && !hasSubmittableInput && canStartVoiceInput;
  const handleVoicePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (!isPointerCoarse || event.button !== 0) return;

      event.preventDefault();
    },
    [isPointerCoarse],
  );
  const startVoiceInput = useCallback(() => {
    if (isPointerCoarse) {
      const currentEditor = editorRef.current;
      if (currentEditor && !currentEditor.isDestroyed) {
        blurActiveKeyboardInputWithin(currentEditor.view.dom);
      }
    }
    void voice?.start();
  }, [isPointerCoarse, voice]);
  const dispatchSubmit = useCallback(() => {
    if (editorRef.current) cancelPromptThreadLinkPaste(editorRef.current);
    onSubmit?.();
  }, [onSubmit]);

  // BB only handles /handoff when its built-in mention comes before the follow-up.
  const prepareHandoff = useCallback(() => {
    const { scope } = composer;
    if (surface !== "thread" || destination != null || scope.kind !== "thread") return;
    if (composer.key.startsWith("sent-message:")) return;
    const { text, mentions } = composer.draft;
    const picked = mentions.find(
      (mention) => mention.kind === "command" && isBuiltinHandoff(mention, mention.trigger),
    );
    if (!picked) {
      // A typed command is special only when it leads the draft.
      const typed = /^\s*\/handoff(?=\s|$)/i.exec(text);
      if (!typed) return;
      const to = typed[0].length;
      if (mentions.some((mention) => mention.from < to)) return;
      const command = commandMentionTarget(
        { name: "handoff", source: "command", origin: "builtin", argumentHint: null },
        "/",
      );
      composer.replace({
        text,
        mentions: [{ ...command, from: to - "/handoff".length, to }, ...mentions],
      });
      return;
    }

    const { from, to } = picked;
    const followUp = text.slice(0, from) + text.slice(to);
    const prefix = `${text.slice(from, to)} `;
    const nextMentions: ComposerMention[] = [shiftMention(picked, -from)];
    for (const mention of mentions) {
      if (mention === picked) continue;
      const offset = prefix.length - (mention.from >= to ? to - from : 0);
      nextMentions.push(shiftMention(mention, offset));
    }
    composer.replace({ text: prefix + followUp, mentions: nextMentions });

    // BB trimStarts the text after its command, then synchronously seeds the handoff
    // draft. Put the original leading whitespace back only in that seeded draft.
    const trimmed = followUp.trimStart();
    const whitespaceLength = followUp.length - trimmed.length;
    if (whitespaceLength === 0) return;
    return () => {
      const seeded = composer.draft;
      const [source, ...followUpMentions] = seeded.mentions;
      if (source?.kind !== "thread" || source.threadId !== scope.threadId) return;
      const afterSource = seeded.text.slice(source.to);
      if (afterSource !== `\n\n${trimmed}`) return;
      composer.replace({
        text: seeded.text.slice(0, source.to) + "\n\n" + followUp,
        mentions: [
          source,
          ...followUpMentions.map((mention) => shiftMention(mention, whitespaceLength)),
        ],
      });
    };
  }, [composer, destination, surface]);

  const submitFanoutIfActiveRef = useRef<() => boolean>(() => false);
  const submitNow = useCallback(
    (shouldBlurAfterSubmit = false) => {
      if (!canPrimarySubmit) return;
      if (submitFanoutIfActiveRef.current()) {
        if (shouldBlurAfterSubmit) {
          blurPromptEditor(editorRef.current);
        }
        return;
      }
      const restoreWhitespace = prepareHandoff();
      dispatchSubmit();
      restoreWhitespace?.();
      if (shouldBlurAfterSubmit) {
        blurPromptEditor(editorRef.current);
      }
    },
    [canPrimarySubmit, dispatchSubmit, prepareHandoff],
  );

  const effectiveSubmitDisabledReason = secretPaste.hasPendingSecrets
    ? PENDING_SECRETS_SUBMIT_BLOCKED_REASON
    : submitDisabledReason;
  const attachmentUploadTitle = "Uploading attachments...";
  const effectiveSubmitTitle = queued
    ? "Send queued until uploads finish. Cancel send"
    : canQueue
      ? "Send when uploads finish"
      : isAttaching
        ? attachmentUploadTitle
        : !canSubmit && effectiveSubmitDisabledReason
          ? effectiveSubmitDisabledReason
          : submitTitle;

  /** The typed words are about to become the picked skill, so they are not sent as they are. */
  const waitsForPick = useCallback(() => {
    if (heldPickRef.current?.key !== composerKeyRef.current) return false;
    rendererRef.current.showError("Wait for the picked skill to load before sending.");
    return true;
  }, []);

  const submitPrompt = useCallback(() => {
    if (waitsForPick()) return;
    if (secretPaste.hasPendingSecrets) {
      secretPaste.warnPendingSubmit();
      return;
    }
    const blur = blurAfterPointerSubmitRef.current;
    blurAfterPointerSubmitRef.current = false;
    if (queued) cancel();
    else if (canQueue) queue(blur);
    else submitNow(blur);
  }, [waitsForPick, secretPaste, queued, cancel, canQueue, queue, submitNow]);

  const composerDispatch = useComposerDispatch({
    surface,
    composer,
    isRunning,
    hasModifierSubmit: Boolean(onModifierSubmit),
    primaryShortcut: primarySubmitAction.shortcut,
    canPrimarySubmit,
    canQueue,
    queued,
    hasPendingSecrets: secretPaste.hasPendingSecrets,
    warnPendingSecrets: secretPaste.warnPendingSubmit,
    submitPrompt,
    focusEditor: focusEnd,
  });
  submitFanoutIfActiveRef.current = composerDispatch.submitFanoutIfActive;

  useLayoutEffect(() => {
    const baseline = voiceSubmitBaselineRef.current;
    if (baseline === null || value === baseline) return;
    voiceSubmitBaselineRef.current = null;
    if (canSubmitVoiceTranscript) dispatchSubmit();
  }, [value, canSubmitVoiceTranscript, dispatchSubmit]);

  const handleSubmitClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      blurAfterPointerSubmitRef.current = blurOnPointerSubmit && event.detail > 0;
    },
    [blurOnPointerSubmit],
  );

  const handleTouchSubmit = useCallback(() => {
    blurAfterPointerSubmitRef.current = blurOnPointerSubmit;
    submitPrompt();
  }, [blurOnPointerSubmit, submitPrompt]);

  const handleSubmitPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return;
      if (isPointerCoarse) {
        event.preventDefault();
        return;
      }
      const currentEditor = editorRef.current;
      const editorElement = currentEditor?.view.dom;
      const activeElement = editorElement?.ownerDocument.activeElement;
      if (
        !currentEditor ||
        currentEditor.isDestroyed ||
        !editorElement?.contains(activeElement ?? null)
      ) {
        return;
      }

      event.preventDefault();
    },
    [isPointerCoarse],
  );

  const [pendingCommandSubmit, setPendingCommandSubmit] = useState(false);
  useEffect(() => {
    if (!pendingCommandSubmit) return;
    setPendingCommandSubmit(false);
    submitNow();
  }, [pendingCommandSubmit, submitNow]);

  // BB marks the commands it runs on pick (/clear, /compact, /handoff) with `submitOnSelect`;
  // live provider commands like /goal only insert.
  const chooseSuggestion = useCallback(
    (item: TypeaheadSuggestion) => {
      applyTrigger(item);
      if (
        item.kind === "command" &&
        activeTrigger?.kind === "command" &&
        submitsOnSelect(item, activeTrigger.char)
      ) {
        setPendingCommandSubmit(true);
      }
    },
    [activeTrigger, applyTrigger],
  );

  const submitModifierPrompt = useCallback(() => {
    if (waitsForPick()) return;
    if (secretPaste.hasPendingSecrets) {
      secretPaste.warnPendingSubmit();
      return;
    }
    if (!canModifierSubmit || !onModifierSubmit) return;
    const restoreWhitespace = prepareHandoff();
    if (editorRef.current) cancelPromptThreadLinkPaste(editorRef.current);
    onModifierSubmit();
    restoreWhitespace?.();
  }, [waitsForPick, secretPaste, canModifierSubmit, onModifierSubmit, prepareHandoff]);

  const applyHistoryDraft = useCallback(
    (draft: ComposerDraftSnapshot) => {
      if (!history) {
        return;
      }

      cancel();
      history.onSelectEntry(draft);
      requestAnimationFrame(() => {
        const currentEditor = editorRef.current;
        if (!currentEditor || currentEditor.isDestroyed) {
          return;
        }

        focusEditorAtEnd(currentEditor);
        syncTriggerState(currentEditor);
        scheduleRevealEditorSelection();
      });
    },
    [cancel, history, scheduleRevealEditorSelection, syncTriggerState],
  );

  const acceptPromptSuggestion = useCallback(
    (suggestion: string | null): boolean => {
      const currentEditor = editorRef.current;
      const liveText =
        currentEditor && !currentEditor.isDestroyed
          ? promptEditorValueFromDoc(currentEditor.state.doc).text
          : valueRef.current;
      const accepted = promptSuggestionToAccept(
        suggestion,
        liveText.length > 0 ? liveText : valueRef.current,
      );
      if (accepted === null) return false;
      dismissPromptSuggestion();
      if (!currentEditor || currentEditor.isDestroyed) {
        onChangeRef.current(accepted, []);
        return true;
      }
      const insertion = currentEditor.chain();
      if (!isPointerCoarse) insertion.focus("end");
      insertion
        .insertContent(promptEditorInlineContentFromValue({ text: accepted, mentions: [] }))
        .run();
      if (!isPointerCoarse) scheduleRevealEditorSelection();
      return true;
    },
    [dismissPromptSuggestion, isPointerCoarse, scheduleRevealEditorSelection],
  );

  const handleAcceptOfferedPromptSuggestion = useCallback(() => {
    acceptPromptSuggestion(offeredPromptSuggestion);
  }, [acceptPromptSuggestion, offeredPromptSuggestion]);

  const handleAttachmentInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const fileList = event.target.files;
      if (!fileList || fileList.length === 0) return;
      attachFilesWithHistory(Array.from(fileList));
      event.target.value = "";
    },
    [attachFilesWithHistory],
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitPrompt();
  };

  const handlePromptBoxMouseDown = useCallback(
    (event: PromptBoxMouseDownEvent) => {
      // React bubbles events from portaled menus here too; those are not the box's chrome.
      if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
      if (!isPromptBoxChromeTarget(event.target)) return;

      const currentEditor = editorRef.current;
      if (!currentEditor || currentEditor.isDestroyed) return;

      event.preventDefault();
      focusEditorAtEnd(currentEditor);
      scheduleRevealEditorSelection();
    },
    [scheduleRevealEditorSelection],
  );

  const handleEditorKeyDown = useCallback(
    (event: KeyboardEvent, isOriginalIPadHardwareEnter = false): boolean =>
      handlePromptEditorKeyDown(
        {
          editor: editorRef.current,
          valueLength: valueRef.current.length,
          isPointerCoarse,
          postCompositionKeyDownEvents,
          dispatchAppCommandKey,
          handleComposerMenuKeyDown,
          showTypeaheadMenu,
          activeSuggestions,
          selectedIndex,
          setSelectedSuggestionKey: setHighlight,
          isLoadingCommands:
            typeaheadMenuState.trigger === "command" && typeaheadMenuState.state.kind === "loading",
          chooseSuggestion,
          applyTrigger,
          offeredPromptSuggestion,
          dismissPromptSuggestion,
          acceptPromptSuggestion,
          onEscape,
          history,
          historySession,
          setHistorySession,
          applyHistoryDraft,
          hasModifierSubmit: Boolean(onModifierSubmit),
          onDispatchShortcut: composerDispatch.handleDispatchKeyDown,
          submitModifierPrompt,
          submitPrompt,
        },
        event,
        isOriginalIPadHardwareEnter,
      ),
    [
      acceptPromptSuggestion,
      activeSuggestions,
      applyHistoryDraft,
      applyTrigger,
      chooseSuggestion,
      composerDispatch.handleDispatchKeyDown,
      dismissPromptSuggestion,
      dispatchAppCommandKey,
      handleComposerMenuKeyDown,
      history,
      historySession,
      isPointerCoarse,
      offeredPromptSuggestion,
      onEscape,
      onModifierSubmit,
      postCompositionKeyDownEvents,
      selectedIndex,
      setHighlight,
      showTypeaheadMenu,
      typeaheadMenuState,
      submitModifierPrompt,
      submitPrompt,
    ],
  );

  useLayoutEffect(() => {
    handleEditorKeyDownRef.current = handleEditorKeyDown;
  }, [handleEditorKeyDown]);

  const draftSaveAvailable = contributions.sendMenuItems.some(
    ({ pluginId, item }) => pluginId === "drafts" && item.id === "drafts",
  );
  const submitDisabledTooltip = canQueue
    ? effectiveSubmitTitle
    : !canSubmit
      ? isAttaching
        ? attachmentUploadTitle
        : effectiveSubmitDisabledReason
      : undefined;

  return (
    // The form delegates keys and presses from the editor and controls inside it.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      ref={formRef}
      data-promptbox=""
      data-t3-composer=""
      data-promptbox-voice-active={showVoiceActionGroup ? "" : undefined}
      onSubmit={handleSubmit}
      onKeyDownCapture={(event) => {
        if (queued && isNonImeKey(event.nativeEvent, "Escape")) {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
      onKeyDown={(event) => handleComposerMenuKeyDown(event.nativeEvent)}
      onMouseDown={handlePromptBoxMouseDown}
      onDragOver={(event) => {
        if (!onAttachFiles) return;
        event.preventDefault();
      }}
      onDrop={(event) => {
        if (!onAttachFiles) return;
        event.preventDefault();
        if (!event.dataTransfer?.files || event.dataTransfer.files.length === 0) return;
        attachFilesWithHistory(Array.from(event.dataTransfer.files));
      }}
      className="group/promptbox relative w-full"
    >
      <input
        ref={attachmentInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleAttachmentInputChange}
      />
      {destination ? (
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- keeps focus on BB's buttons inside; adds no interaction of its own.
        <div
          inert={showVoiceActionGroup ? true : undefined}
          className="px-3 pt-1"
          onMouseDown={keepEditorFocusOnButtonPress}
        >
          {destination}
        </div>
      ) : null}
      {voice && failedVoiceRecordings.length > 0 ? (
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- keeps focus on BB's buttons inside; adds no interaction of its own.
        <div className="contents" onMouseDown={keepEditorFocusOnButtonPress}>
          <FailedVoiceRecordings
            recordings={failedVoiceRecordings}
            className="px-1 pt-1"
            retryDisabled={false}
            onRetry={voice.retry}
            onDownload={voice.download}
            onDiscard={voice.discard}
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
            showVoiceActionGroup && "pointer-events-none",
          )}
        >
          <div data-promptbox-expanded-only="" inert={showVoiceActionGroup ? true : undefined}>
            <SecretPasteTraySlot state={secretPaste} />
            <AttachmentPreview
              attachments={attachments}
              pendingUploads={pendingUploads}
              attachmentProjectId={attachmentProjectId}
              expandedImageIndex={expandedImageIndex}
              onExpandedImageIndexChange={setExpandedImageIndex}
              onRemoveAttachment={onUpdateAttachments ? removeAttachment : undefined}
            />
            {attachmentError ? (
              <div className="mx-3 mb-1 mt-1 text-xs text-destructive">{attachmentError}</div>
            ) : null}
          </div>
          <div data-promptbox-input-region="" className="relative">
            <div data-promptbox-expanded-only="">
              <AppCommandShortcutHint
                shortcut={focusComposerShortcut}
                className="absolute right-2 top-2 z-20 group-focus-within/promptbox:hidden"
              />
            </div>
            <ComposerEditorSlot
              editor={editor}
              scrollContainerRef={editorScrollContainerRef}
              inputLocked={composerInputLocked}
              minHeight={minHeight}
              layout={isThreadLayout ? "thread" : "root-compose"}
              resolveMentionLink={mentionResolveLink}
              promptSuggestion={offeredPromptSuggestion}
            />
          </div>
          <ComposerRoot
            rootRef={formRef}
            editor={composerEditor}
            menuRef={typeaheadMenuRef}
            menuOpen={composerMenuOpen}
          />
          {/* Mounted with the composer, so a menu that opens with results is still announced. */}
          <p className="sr-only" aria-live="polite" aria-atomic="true">
            {showTypeaheadMenu && composerMenu?.kind !== "plugin"
              ? typeaheadAnnouncement(typeaheadMenuState)
              : ""}
          </p>
          <ComposerPopupHost
            open={composerMenuOpen}
            placement={mentionMenuPlacement}
            label={popupContribution?.popup.label ?? "Suggestions"}
            interactive={popupContribution !== null}
            popupKey={popupContribution?.key ?? null}
            popupRef={typeaheadMenuRef}
            composerRef={formRef}
            onClose={dismissComposerMenu}
          >
            {popupContribution !== null ? (
              <contributions.Popup
                key={popupContribution.key}
                contribution={popupContribution}
                onClose={() => dismissComposerMenu(true)}
              />
            ) : (
              <MentionMenu
                state={typeaheadMenuState}
                selectedIndex={selectedIndex}
                listboxId={typeaheadListboxId}
                onApply={chooseSuggestion}
                onRetry={retrySearch}
                onDismiss={isPointerCoarse ? closeSuggestions : undefined}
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
            onAttachClick={onAttachFiles ? () => attachmentInputRef.current?.click() : undefined}
            onApplyPromptAction={applyPromptAction}
            ActionsSlot={contributions.Actions}
            draftSaveAvailable={draftSaveAvailable}
            voice={voice}
            isVoiceActionPresent={isVoiceActionPresent}
            isVoiceActionVisible={isVoiceActionVisible}
            voiceActionTransition={voiceActionTransition}
            renderedVoiceActionState={renderedVoiceActionState}
            showVoiceActionGroup={showVoiceActionGroup}
            canStartVoiceInput={canStartVoiceInput}
            showVoiceAsPrimaryAction={showVoiceAsPrimaryAction}
            onVoicePointerDown={handleVoicePointerDown}
            onStartVoiceInput={startVoiceInput}
            onCancelVoiceInput={cancelVoiceInput}
            offeredPromptSuggestion={offeredPromptSuggestion}
            isPointerCoarse={isPointerCoarse}
            onAcceptPromptSuggestion={handleAcceptOfferedPromptSuggestion}
            showStop={showStop}
            onStop={onStop}
            canSubmit={canSubmit}
            submitIcon={queued ? "Clock" : submitIcon}
            submitLabel={submitLabel}
            submitDisabledReason={submitDisabledTooltip}
            isBusy={isSubmitting || (isAttaching && !canQueue)}
            submitTitle={effectiveSubmitTitle}
            onSubmitPointerDown={handleSubmitPointerDown}
            onSubmitClick={handleSubmitClick}
            onTouchSubmit={handleTouchSubmit}
          />
        </div>
      </div>
    </form>
  );
}
