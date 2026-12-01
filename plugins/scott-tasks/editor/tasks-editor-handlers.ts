import type { MarkdownSession } from "@bb-plugins/markdown-editor/engine";
import { isNodeSelection, type Editor, type EditorOptions } from "@tiptap/core";
import { BubbleMenuPlugin } from "@tiptap/extension-bubble-menu";
import type { SuggestionProps } from "@tiptap/suggestion";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import type { MentionItem, MentionSuggestionHandle } from "./extensions.js";
import { handleEditorLinkClick } from "./links.js";

/** A ref read at call time, so handlers built once see the latest value. */
interface Ref<T> {
  current: T;
}

export interface MentionPopoverState {
  items: MentionItem[];
  clientRect: (() => DOMRect | null) | null;
  command: (item: MentionItem) => void;
  selectedIndex: number;
}

type SetMention = (next: MentionPopoverState | null) => void;

function moveMentionSelection(state: MentionPopoverState, step: 1 | -1): MentionPopoverState {
  const count = state.items.length;
  return { ...state, selectedIndex: (state.selectedIndex + step + count) % count };
}

function handleMentionKeyDown(
  event: KeyboardEvent,
  state: MentionPopoverState | null,
  setMention: SetMention,
): boolean {
  if (!state || state.items.length === 0) return false;
  if (event.key === "ArrowDown") {
    setMention(moveMentionSelection(state, 1));
    return true;
  }
  if (event.key === "ArrowUp") {
    setMention(moveMentionSelection(state, -1));
    return true;
  }
  if (isNonImeKey(event, "Enter") || event.key === "Tab") {
    const item = state.items[state.selectedIndex];
    if (item) state.command(item);
    return true;
  }
  if (isNonImeKey(event, "Escape")) {
    setMention(null);
    return true;
  }
  return false;
}

/** The mention suggestion handle that drives the popover through `setMention`. */
export function createMentionHandle(
  mentionItemsRef: Ref<((query: string) => Promise<MentionItem[]>) | undefined>,
  mentionRef: Ref<MentionPopoverState | null>,
  setMention: SetMention,
): MentionSuggestionHandle {
  return {
    getItems: (query) => mentionItemsRef.current?.(query) ?? Promise.resolve([]),
    onChange: (props: SuggestionProps<MentionItem, MentionItem>) => {
      const previous = mentionRef.current;
      setMention({
        items: props.items,
        clientRect: props.clientRect ?? null,
        command: props.command,
        selectedIndex: Math.min(previous?.selectedIndex ?? 0, Math.max(0, props.items.length - 1)),
      });
    },
    onExit: () => setMention(null),
    onKeyDown: (event) => handleMentionKeyDown(event, mentionRef.current, setMention),
  };
}

interface SubmitOnEnterOptions {
  onSubmit: (() => void) | undefined;
  readOnly: boolean;
  mention: MentionPopoverState | null;
  canSubmitWithEnter: boolean;
}

/** Submits on Mod+Enter, or on plain Enter when allowed; returns whether it handled the key. */
export function submitOnEnter(event: KeyboardEvent, options: SubmitOnEnterOptions): boolean {
  const { onSubmit, mention } = options;
  if (!onSubmit || options.readOnly) return false;
  if (!isNonImeKey(event, "Enter")) return false;
  if (mention && mention.items.length > 0) return false;

  const withPrimaryMod = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
  const plainEnter = !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey;

  if (event.shiftKey && !withPrimaryMod) return false;
  if (!withPrimaryMod && !plainEnter) return false;
  if (plainEnter && !options.canSubmitWithEnter) return false;

  event.preventDefault();
  onSubmit();
  return true;
}

interface FileTransferOptions {
  attachFiles: ((files: File[]) => void) | undefined;
  canUpload: boolean;
  upload(file: File): Promise<boolean>;
  /** Called before the transfer is handled; drops cancel the browser default, pastes do not. */
  preventDefault?: () => void;
}

/** Attaches pasted or dropped files, or uploads the first image; returns whether it handled them. */
export function handleFileTransfer(files: File[], options: FileTransferOptions): boolean {
  if (options.attachFiles) {
    if (files.length === 0) return false;
    options.preventDefault?.();
    options.attachFiles(files);
    return true;
  }
  if (!options.canUpload) return false;
  const file = files.find((candidate) => candidate.type.startsWith("image/"));
  if (!file) return false;
  options.preventDefault?.();
  void options.upload(file);
  return true;
}

type UploadImage = (file: File) => Promise<{ url: string; attachmentId: string }>;

/** Uploads an image file and inserts it at the selection; returns false for non-images. */
export async function uploadImage(
  editor: Editor,
  handler: UploadImage | undefined,
  file: File,
): Promise<boolean> {
  if (!handler || !file.type.startsWith("image/")) return false;
  const result = await handler(file);
  editor.chain().focus().setImage({ src: result.url, alt: file.name }).run();
  return true;
}

export interface EditorPropsRefs {
  ariaLabelRef: Ref<string | undefined>;
  navigateRef: Ref<{ openUrl(href: string): boolean }>;
  onSubmitRef: Ref<(() => void) | undefined>;
  mentionRef: Ref<MentionPopoverState | null>;
  canSubmitWithEnterRef: Ref<boolean>;
  attachFilesRef: Ref<((files: File[]) => void) | undefined>;
  uploadRef: Ref<UploadImage | undefined>;
}

/** ProseMirror props for the editor: link clicks, Enter-to-submit, and file paste/drop. */
export function createEditorProps(
  refs: EditorPropsRefs,
  readOnly: boolean,
  getEditor: () => Editor,
): EditorOptions["editorProps"] {
  const upload = (file: File) => uploadImage(getEditor(), refs.uploadRef.current, file);
  const transfer = (files: File[], preventDefault?: () => void) =>
    handleFileTransfer(files, {
      attachFiles: refs.attachFilesRef.current,
      canUpload: Boolean(refs.uploadRef.current),
      upload,
      preventDefault,
    });
  const ariaLabel = refs.ariaLabelRef.current;
  return {
    attributes: ariaLabel === undefined ? {} : { "aria-label": ariaLabel },
    handleDOMEvents: {
      click: (_view, event) =>
        handleEditorLinkClick(event, {
          url: (href) => refs.navigateRef.current.openUrl(href),
        }),
    },
    handleKeyDown: (_view, event) =>
      submitOnEnter(event, {
        onSubmit: refs.onSubmitRef.current,
        readOnly,
        mention: refs.mentionRef.current,
        canSubmitWithEnter: refs.canSubmitWithEnterRef.current,
      }),
    handlePaste: (_view, event) => transfer([...(event.clipboardData?.files ?? [])]),
    handleDrop: (_view, event) =>
      transfer([...(event.dataTransfer?.files ?? [])], () => event.preventDefault()),
  };
}

/** Appends an empty paragraph when the document ends in a leaf, so there is somewhere to type. */
export function ensureTrailingParagraph(editor: Editor): void {
  const last = editor.state.doc.lastChild;
  const paragraph = editor.state.schema.nodes.paragraph;
  if (paragraph && last && last.type.isLeaf) {
    editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, paragraph.create()));
  }
}

interface BubbleMenuOptions {
  element: HTMLElement;
  rootRef: Ref<HTMLElement | null>;
  presentation: Ref<{ source: boolean; reason: string | null }>;
}

/** Registers the formatting bubble menu, shown over a non-empty text selection in rich mode. */
export function registerBubbleMenu(editor: Editor, options: BubbleMenuOptions): void {
  const { rootRef, presentation } = options;
  editor.registerPlugin(
    BubbleMenuPlugin({
      pluginKey: "tasksBubbleMenu",
      editor,
      element: options.element,
      updateDelay: 150,
      tippyOptions: {
        duration: 120,
        placement: "top",
        maxWidth: "none",
        zIndex: 40,
        appendTo: () => rootRef.current?.parentElement ?? document.body,
      },
      shouldShow: ({ editor: bubbleEditor, state, from, to }) => {
        const { selection } = state;
        if (
          presentation.current.source ||
          presentation.current.reason ||
          !bubbleEditor.isEditable ||
          selection.empty
        )
          return false;
        if (isNodeSelection(selection)) return false;
        return state.doc.textBetween(from, to).trim().length > 0;
      },
    }),
  );
}

/** The editor's current Markdown, from the document session when there is one. */
export function readMarkdown(editor: Editor, session: MarkdownSession | null): string {
  return session ? session.getMarkdown() : editor.storage.markdown.getMarkdown();
}

/** A click listener that opens the thread behind a thread-mention pill. */
export function createThreadMentionClick(
  openThreadRef: Ref<((threadId: string) => void) | undefined>,
): (event: MouseEvent) => void {
  return (event) => {
    if (!(event.target instanceof Element)) return;
    const pill = event.target.closest("[data-thread-mention]");
    const threadId = pill?.getAttribute("data-thread-mention");
    if (threadId && openThreadRef.current) {
      event.preventDefault();
      openThreadRef.current(threadId);
    }
  };
}
