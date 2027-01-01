import {
  type ExperimentalComposerInput,
  type ExperimentalComposerRendererApi,
} from "@get-bb/plugin-sdk/app";
import { useEditor } from "@tiptap/react";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { cn } from "@bb-plugins/ui/utils";
import type { TypedInput } from "../../core/setting-keywords";
import { AttachmentHistory } from "../editor/attachment-history";
import { refreshPromptDecorations } from "../editor/prompt-decoration-extension";
import { removeEmptyBlockquotes } from "../editor/prompt-editor-blockquote";
import { promptEditorExtensions } from "../editor/prompt-editor-extensions";
import {
  promptEditorClipboardTextFromSlice,
  promptEditorContentFromValue,
  promptEditorCopiedSlice,
  promptEditorValueFromDoc,
} from "../editor/prompt-editor-serialization";
import { createPromptThreadLinkPasteExtension } from "../editor/prompt-thread-link-paste";
import type { TriggerTracker } from "../mentions/trigger-tracker";
import type { SecretPasteController } from "../secrets/useSecretPaste";
import { useLatest } from "../useLatest";
import { useComposerHandle, useEditorSession } from "./composer-handle";
import { EditorKeys } from "./editor-keys";
import { handlePromptEditorPaste } from "./prompt-clipboard";
import type { AttachmentActions } from "./useAttachments";

/** Keeps a click on a link in the prompt from opening it. */
export function suppressPromptEditorAnchorActivation(event: Event): boolean {
  if (!(event.target instanceof Element)) return false;
  if (event.target.closest("a[href]") === null) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

/**
 * What the person is putting in with this edit, for the setting keywords. The browser puts in text
 * that was not typed too, such as a paste or a Redo, which ProseMirror reads like typing.
 */
class TextInput {
  private isPutIn = false;
  private typed: TypedInput | null = null;

  putIn() {
    this.isPutIn = true;
  }
  composing() {
    this.isPutIn = false;
  }
  before(inputType: string) {
    // A paste can end a composition before its own text goes in.
    if (!/Composition/.test(inputType)) {
      this.isPutIn = !/^insert(Replacement)?Text$/.test(inputType);
    }
  }
  /** The edit of `typed` follows at once, or never. */
  type(typed: TypedInput) {
    if (this.isPutIn) return;
    this.typed = typed;
    queueMicrotask(() => {
      this.typed = null;
    });
  }
  take(): TypedInput | null {
    const { typed } = this;
    this.typed = null;
    this.isPutIn = false;
    return typed;
  }
}

export interface PromptEditorOptions {
  id: string | undefined;
  placeholder: string;
  /** Whether something else is drawn in the placeholder's place. */
  hidesPlaceholder: boolean;
  isEditable: boolean;
  isTouch: boolean;
  /** Whether bb is taking the draft, after which a late thread link must not change it. */
  isTaken: boolean;
  modifierShortcut: string | undefined;
  /** Changes when the composer turns to another draft. */
  draftScope: string;
  renderer: ExperimentalComposerRendererApi;
  promptActions: ExperimentalComposerInput["promptActions"];
  tracker: TriggerTracker;
  secrets: SecretPasteController;
  attachments: AttachmentActions;
  acceptsFiles: boolean;
  /** `isHardwareEnter` is true for Enter on an iPad's own keyboard. */
  onKeyDown: (event: KeyboardEvent, keys: EditorKeys, isHardwareEnter: boolean) => boolean;
}

/** Makes the prompt's TipTap editor, and connects it to this composer's session. */
export function usePromptEditor(options: PromptEditorOptions) {
  const session = useEditorSession();
  const { draft } = useComposerHandle();
  const latest = useLatest(options);
  const [keys] = useState(() => new EditorKeys());
  const [input] = useState(() => new TextInput());
  const { tracker, renderer, placeholder, isEditable, isTouch, modifierShortcut } = options;
  const shownPlaceholder = options.hidesPlaceholder ? "" : placeholder;
  const enterKeyHint = isTouch ? "enter" : "send";
  // The draft the editor opens on. Later ones reach it through `pull`.
  const [opened] = useState(() => ({ text: draft.text, mentions: draft.mentions }));
  const [content] = useState(() => promptEditorContentFromValue(opened));

  const extensions = useMemo(() => {
    const links = () => latest.current.renderer.threadLinks;
    return [
      ...promptEditorExtensions({
        getPlaceholder: () => (latest.current.hidesPlaceholder ? "" : latest.current.placeholder),
        getDecorationSources: () => latest.current.renderer.decorationSources,
      }),
      createPromptThreadLinkPasteExtension({
        parseLink: (url) => links().parse(url),
        getCachedThread: (threadId) => links().cached(threadId),
        resolveThreads: (threadIds, signal, onBatch) => links().resolve(threadIds, signal, onBatch),
      }),
      AttachmentHistory.configure({
        onChange: (id, present) => latest.current.attachments.setPresence(id, present),
      }),
    ];
  }, [latest]);

  const editor = useEditor(
    {
      extensions,
      content,
      immediatelyRender: false,
      editorProps: {
        attributes: {
          "aria-label": placeholder,
          "data-placeholder": shownPlaceholder,
          ...(modifierShortcut === undefined ? {} : { "aria-keyshortcuts": modifierShortcut }),
          autocomplete: "off",
          class: cn(
            "min-h-full whitespace-pre-wrap break-words outline-none",
            "placeholder:select-none placeholder:text-subtle-foreground",
          ),
          enterkeyhint: enterKeyHint,
          ...(options.id ? { id: options.id } : {}),
          role: "textbox",
        },
        transformCopied: (slice, view) => promptEditorCopiedSlice(slice, view.state.selection),
        clipboardTextSerializer: (slice, view) =>
          promptEditorClipboardTextFromSlice(slice, view.state.schema),
        handleDOMEvents: {
          auxclick: (_view, event) => suppressPromptEditorAnchorActivation(event),
          click: (_view, event) => suppressPromptEditorAnchorActivation(event),
          focus: () => {
            if (tracker.menu?.kind === "plugin") tracker.dismiss();
            return false;
          },
          blur: () => {
            keys.released();
            tracker.left();
            return false;
          },
          cut: () => {
            queueMicrotask(() => {
              if (session.editor) removeEmptyBlockquotes(session.editor);
            });
            return false;
          },
          paste: () => {
            input.putIn();
            return false;
          },
          drop: () => {
            input.putIn();
            return false;
          },
          compositionstart: () => {
            input.composing();
            return false;
          },
          beforeinput: (_view, { inputType }) => {
            input.before(inputType);
            return false;
          },
          compositionend: (view, event) => {
            if (view.composing) keys.compositionEnded(event);
            return false;
          },
          keydown: (view, event) =>
            keys.pressed(event, { isEditable: view.editable, isComposing: view.composing }) &&
            latest.current.onKeyDown(event, keys, true),
          keyup: () => {
            keys.released();
            return false;
          },
        },
        handleClick: () => {
          if (session.editor) tracker.caretMoved(session.editor);
          return false;
        },
        handleKeyDown: (_view, event) => latest.current.onKeyDown(event, keys, false),
        handleTextInput: ({ state: { doc } }, from, _to, text) => {
          input.type({
            text,
            start: () => promptEditorValueFromDoc(doc.cut(0, from)).text.length,
          });
          return false;
        },
        handlePaste: (view, event, slice) => {
          const { attachments, acceptsFiles, promptActions, renderer, secrets } = latest.current;
          const { clipboard, showError, threadLinks } = renderer;
          const isPlainPaste = keys.takePlainPaste();
          const readCopiedMessage = (html: string) => clipboard.readMessage(html);
          if (secrets.handlePaste(event, { skip: isPlainPaste, readCopiedMessage })) return true;
          return handlePromptEditorPaste(
            {
              session,
              isPlainPaste,
              attach: acceptsFiles ? attachments.attach : undefined,
              promptActions,
              parseLink: (url) => threadLinks.parse(url),
              readCopiedMessage,
              readCopiedMessageImage: (imageUrl, signal) =>
                clipboard.readMessageImage(imageUrl, signal),
              showError: (message) => showError(message),
            },
            view,
            event,
            slice,
          );
        },
      },
      onSelectionUpdate({ editor: updated, transaction }) {
        if (transaction.docChanged) return;
        tracker.caretMoved(updated);
        session.reveal();
      },
      onUpdate({ editor: updated, transaction }) {
        if (session.isQuietEdit) return;
        if (transaction.docChanged) tracker.edited(transaction);
        session.report(input.take());
        tracker.caretMoved(updated);
        if (transaction.getMeta("uiEvent") !== undefined) session.reveal();
      },
    },
    [],
  );

  useLayoutEffect(() => {
    if (!editor) return;
    session.attach(editor, opened);
    return () => session.detach();
  }, [editor, opened, session]);

  useEffect(() => {
    if (editor) session.setEditable(isEditable);
  }, [editor, isEditable, session]);

  // A link pasted into one draft must not turn into a pill in the next, nor in one bb is taking.
  const { draftScope, isTaken } = options;
  useLayoutEffect(() => {
    if (editor) session.keepPastedLinks();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- another draft is the trigger.
  }, [draftScope, editor, session]);
  useLayoutEffect(() => {
    if (editor && isTaken) session.keepPastedLinks();
  }, [editor, isTaken, session]);

  const { decorationSources } = renderer;
  useEffect(() => {
    if (editor && !editor.isDestroyed) refreshPromptDecorations(editor);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the sources and the draft they mark are the trigger.
  }, [decorationSources, draftScope, editor]);

  useLayoutEffect(() => {
    if (!editor) return;
    const { dom } = editor.view;
    dom.setAttribute("aria-label", placeholder);
    dom.setAttribute("data-placeholder", shownPlaceholder);
    dom.setAttribute("enterkeyhint", enterKeyHint);
    editor.view.dispatch(editor.state.tr);
  }, [editor, enterKeyHint, placeholder, shownPlaceholder]);

  const { text, mentions } = draft;
  useLayoutEffect(() => {
    if (editor) session.pull({ text, mentions });
  }, [editor, mentions, session, text]);

  return editor;
}
