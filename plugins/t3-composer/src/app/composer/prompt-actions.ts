import type {
  ComposerDraftSnapshot,
  ExperimentalComposerPromptAction as PromptAction,
} from "@get-bb/plugin-sdk/app";
import type { Editor } from "@tiptap/react";
import { mentionInRange, shiftMention } from "../../core/mentions";
import type { EditorSession } from "../editor/editor-session";
import { findActiveTrigger, type TypeaheadTrigger } from "../mentions/find-active-trigger";
import type { TriggerTracker } from "../mentions/trigger-tracker";
import { promptActionCommandFromAction, type PromptActionCommand } from "./prompt-clipboard";

type Prompt = Pick<ComposerDraftSnapshot, "text" | "mentions">;

/** The prompt with `command` in front, in place of the command that leads it now. */
export function withLeadingCommand(
  { text, mentions }: Prompt,
  { target, serializedText, trailingText }: PromptActionCommand,
): Prompt {
  const leading = mentions.find(({ kind, from }) => kind === "command" && from === 0);
  const rest = text.slice(leading?.to ?? 0).trimStart();
  const prefix = `${serializedText}${trailingText}`;
  const shift = prefix.length - (text.length - rest.length);
  return {
    text: `${prefix}${rest}`,
    mentions: [
      mentionInRange(target, 0, serializedText.length),
      ...mentions
        .filter((mention) => mention !== leading)
        .map((mention) => shiftMention(mention, shift)),
    ],
  };
}

/** Whether the caret is right after `text`, or in the menu it opens. */
function isAlreadyAt(editor: Editor, text: string, triggers: readonly TypeaheadTrigger[]) {
  const { doc, selection } = editor.state;
  if (!selection.empty) return false;
  if (doc.textBetween(0, selection.from, "\n", "\n").endsWith(text)) return true;
  const open = findActiveTrigger(editor, triggers);
  return open?.kind === "command" && open.char === text && open.to === selection.from;
}

/** Does what a row of the + menu asks: puts a command first, or opens the menu its text opens. */
export function applyPromptAction(
  action: PromptAction,
  {
    session,
    tracker,
    triggers,
    draft,
  }: {
    session: EditorSession;
    tracker: TriggerTracker;
    triggers: readonly TypeaheadTrigger[];
    draft: Prompt;
  },
) {
  if (action.text.length === 0) return;
  const { editor } = session;
  const command = promptActionCommandFromAction(action);
  if (command) {
    session.write(withLeadingCommand(draft, command));
    session.settle((settled) => settled.commands.focus("end"));
    return;
  }
  if (!editor) {
    if (!draft.text.endsWith(action.text))
      session.write({ text: `${draft.text}${action.text}`, mentions: draft.mentions });
    return;
  }
  if (!isAlreadyAt(editor, action.text, triggers)) {
    tracker.reset();
    session.insert({ text: action.text, mentions: [] }, { focus: true });
  }
  session.settle();
}
