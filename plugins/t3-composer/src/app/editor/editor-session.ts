import type { ComposerDraftSnapshot, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { sameMention } from "../../core/mentions";
import type { TypedInput } from "../../core/setting-keywords";
import { TypedText } from "../../core/typed-text";
import { shared } from "../window";
import {
  promptEditorContentFromValue,
  promptEditorInlineContentFromValue,
  promptEditorValueFromDoc,
  type PromptEditorValue,
} from "./prompt-editor-serialization";
import { cancelPromptThreadLinkPaste } from "./prompt-thread-link-paste";
import { revealSelection } from "./reveal-selection";

type Prompt = Pick<ComposerDraftSnapshot, "text" | "mentions">;

export function arePromptsEqual(left: Prompt | null, right: Prompt): boolean {
  if (left === null || left.text !== right.text) return false;
  if (left.mentions === right.mentions) return true;
  return (
    left.mentions.length === right.mentions.length &&
    left.mentions.every((mention, index) => sameMention(mention, right.mentions[index]!))
  );
}

export interface InsertOptions {
  /** Puts it in as paragraphs of its own instead of into the line the caret is in. */
  block?: boolean;
  /** Puts it after the draft instead of at the caret. */
  atEnd?: boolean;
  /** Takes focus on a touch screen too, where that opens the keyboard. */
  focus?: boolean;
  /** Notes on the edit, by ProseMirror meta key. */
  meta?: [key: Parameters<Editor["state"]["tr"]["setMeta"]>[0], value: unknown][];
}

/** What follows the caret: the `/` and `@` menu. */
export interface CaretFollower {
  /** The caret is somewhere else, or the text around it is. */
  caretMoved(editor: Editor): void;
  /** What was dismissed no longer counts, as when another draft takes the place of this one. */
  reset(): void;
}

/**
 * One composer's editor between renders, and the only code that moves text between it and bb's
 * draft: `report` for what the editor changed, `pull` for what bb changed. It lives as long as the
 * composer is mounted, so everything that edits the prompt goes through it, before the editor
 * exists too.
 */
export class EditorSession {
  /** Which of the draft's characters the person typed. */
  readonly typed = new TypedText();
  /** The box the editor scrolls in. */
  readonly scroller: { current: HTMLDivElement | null } = { current: null };
  private mounted: Editor | null = null;
  /** What the editor and bb's draft last agreed on. */
  private synced: Prompt | null = null;
  private isQuiet = false;
  private wantsFocus = false;
  private revealFrame: number | null = null;
  private readonly settling = new Set<number>();
  private follower: CaretFollower | null = null;

  constructor(
    private composer: PluginComposerApi,
    private isTouch: boolean,
  ) {}

  /** Each render brings the composer it is for. */
  connect(composer: PluginComposerApi, isTouch: boolean) {
    this.composer = composer;
    this.isTouch = isTouch;
  }

  follow(follower: CaretFollower) {
    this.follower = follower;
  }

  /** Takes an editor made with `opened`. `pull` brings it what the draft has become since. */
  attach(editor: Editor, opened: Prompt) {
    this.mounted = editor;
    this.synced = opened;
    if (!this.wantsFocus) return;
    this.wantsFocus = false;
    if (!this.isTouch) this.focusEnd();
  }

  detach() {
    this.mounted = null;
    if (this.revealFrame !== null) cancelAnimationFrame(this.revealFrame);
    this.revealFrame = null;
    for (const frame of this.settling) cancelAnimationFrame(frame);
    this.settling.clear();
  }

  /** The editor, or null while there is none to edit. */
  get editor(): Editor | null {
    return this.mounted?.isDestroyed === false ? this.mounted : null;
  }

  setEditable(isEditable: boolean) {
    const { editor } = this;
    if (!editor) return;
    if (editor.isEditable !== isEditable) editor.setEditable(isEditable);
    const { dom } = editor.view;
    dom.tabIndex = isEditable ? 0 : -1;
    if (isEditable) dom.removeAttribute("aria-readonly");
    else dom.setAttribute("aria-readonly", "true");
  }

  /** The prompt as the editor shows it, or bb's draft before there is one. */
  get prompt(): PromptEditorValue {
    const { editor } = this;
    if (editor) return promptEditorValueFromDoc(editor.state.doc);
    const { text, mentions } = this.composer.draft;
    return { text, mentions: [...mentions] };
  }

  /** The draft's text up to the caret. */
  get textBeforeCaret(): string {
    const { editor } = this;
    if (!editor) return this.composer.draft.text;
    return editor.state.doc.textBetween(0, editor.state.selection.from, "\n", "\n");
  }

  /** Puts `prompt` in bb's draft, from where `pull` brings it to the editor. */
  write({ text, mentions }: Prompt) {
    this.composer.replace({ text, mentions });
  }

  /**
   * Tells bb what the editor holds now. `input` is what the person typed, null for an edit that
   * code made. `trim` changes what bb gets without changing the editor.
   */
  report(input: TypedInput | null, trim: (prompt: PromptEditorValue) => Prompt = (same) => same) {
    const { editor } = this;
    if (!editor || this.isQuiet) return;
    const next = trim(promptEditorValueFromDoc(editor.state.doc));
    const previous = this.synced?.text ?? "";
    this.synced = next;
    this.typed.note(this.composer.key, previous, next.text, input);
    this.write(next);
  }

  /** Runs an edit that is not reported as it happens. */
  quietly(edit: () => void) {
    this.isQuiet = true;
    try {
      edit();
    } finally {
      this.isQuiet = false;
    }
  }

  /** Whether an edit going on now is one of `quietly`. */
  get isQuietEdit(): boolean {
    return this.isQuiet;
  }

  /** Puts bb's draft in the editor. False when the editor has it already. */
  pull(draft: Prompt): boolean {
    const { editor } = this;
    if (!editor || arePromptsEqual(this.synced, draft)) return false;
    const prompt = { text: draft.text, mentions: draft.mentions };
    this.follower?.reset();
    this.typed.forget(this.composer.key, draft.text);
    this.quietly(() => {
      cancelPromptThreadLinkPaste(editor);
      editor.commands.setContent(promptEditorContentFromValue(prompt));
    });
    this.synced = prompt;
    this.follower?.caretMoved(editor);
    this.reveal();
    return true;
  }

  /** Puts `prompt` in at the caret. False when there is no editor to put it in. */
  insert(prompt: Prompt, options: InsertOptions = {}): boolean {
    const { editor, isTouch } = this;
    if (!editor) return false;
    const focuses = options.focus || !isTouch;
    const edit = editor.chain();
    if (focuses) edit.focus(options.atEnd ? "end" : undefined);
    edit.insertContent(
      options.block
        ? promptEditorContentFromValue(prompt)
        : promptEditorInlineContentFromValue(prompt),
    );
    for (const [key, value] of options.meta ?? []) edit.setMeta(key, value);
    edit.run();
    if (focuses) this.reveal();
    return true;
  }

  /** Puts dictated or spoken words in at the caret, apart from the words beside them. */
  insertWords(words: string) {
    const text = words.replace(/\s+/g, " ").trim();
    if (text.length === 0) return;
    const { editor, composer } = this;
    if (!editor) {
      const { draft } = composer;
      const gap = draft.text.length === 0 || /\s$/.test(draft.text) ? "" : " ";
      this.write({ text: `${draft.text}${gap}${text}`, mentions: draft.mentions });
      return;
    }
    const { doc, selection } = editor.state;
    const before = this.textBeforeCaret;
    const after = doc.textBetween(selection.to, doc.content.size, "\n", "\n");
    const lead = before.length > 0 && !/\s$/.test(before) ? " " : "";
    const trail = after.length > 0 && !/^\s/.test(after) ? " " : "";
    this.insert({ text: `${lead}${text}${trail}`, mentions: [] });
  }

  /** Puts pasted text in at the caret, on a line of its own if `ownLine`. */
  insertPasted(text: string, { ownLine = false } = {}) {
    if (text.length === 0) return;
    const { editor, composer } = this;
    const before = this.textBeforeCaret;
    const placed = `${ownLine && before.length > 0 && !before.endsWith("\n") ? "\n" : ""}${text}`;
    if (editor)
      this.insert({ text: placed, mentions: [] }, { focus: true, meta: [["uiEvent", "paste"]] });
    else this.write({ text: `${composer.draft.text}${placed}`, mentions: composer.draft.mentions });
  }

  /** Scrolls the caret into view on the next frame. */
  reveal() {
    if (this.revealFrame !== null) cancelAnimationFrame(this.revealFrame);
    this.revealFrame = requestAnimationFrame(() => {
      this.revealFrame = null;
      if (this.editor && this.scroller.current) revealSelection(this.editor, this.scroller.current);
    });
  }

  /** Gives the editor focus as it is. False when it cannot take it. */
  focus(): boolean {
    const { editor } = this;
    if (!editor?.isEditable || shared.popup.keepsFocusFrom(editor.view.dom)) return false;
    editor.view.focus();
    return true;
  }

  /** Puts the caret after the draft and gives the editor focus, unless an open popup keeps it. */
  focusEnd() {
    const { editor } = this;
    if (!editor) return;
    const { state, view } = editor;
    view.dispatch(state.tr.setSelection(TextSelection.atEnd(state.doc)).scrollIntoView());
    if (!shared.popup.keepsFocusFrom(view.dom)) view.focus();
    this.reveal();
  }

  /** `focusEnd` when bb asks for it: nothing on a touch screen, and later if there is no editor. */
  requestFocus() {
    if (this.isTouch) this.wantsFocus = false;
    else if (this.editor) this.focusEnd();
    else this.wantsFocus = true;
  }

  /** On the next frame, once bb has drawn the edit: gives focus back and follows the caret. */
  settle(focus: (editor: Editor) => void = (editor) => editor.commands.focus()) {
    const frame = requestAnimationFrame(() => {
      this.settling.delete(frame);
      const { editor } = this;
      if (!editor) return;
      focus(editor);
      this.follower?.caretMoved(editor);
      this.reveal();
    });
    this.settling.add(frame);
  }

  blur() {
    this.mounted?.view.dom.blur();
    window.getSelection()?.removeAllRanges();
  }

  /** Leaves thread links just pasted as text, so none turns into a pill in a later draft. */
  keepPastedLinks() {
    if (this.editor) cancelPromptThreadLinkPaste(this.editor);
  }
}
