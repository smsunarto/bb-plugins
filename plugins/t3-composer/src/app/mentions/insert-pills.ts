import type { ExperimentalDroppedThreadMention } from "@get-bb/plugin-sdk/app";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/react";
import type { MentionTarget } from "../../core/mentions";
import type { EditorSession } from "../editor/editor-session";
import type { PromptEditorMentionAttrs } from "../editor/prompt-editor-serialization";
import type { DismissedTriggerRange } from "./trigger-sync";
import type { TriggerTracker } from "./trigger-tracker";

export interface Pill {
  mention: MentionTarget;
  serializedText: string;
}

/** The space a pill needs after it, unless whitespace already follows. */
export function spaceAfter(doc: ProseMirrorNode, position: number): "" | " " {
  const next = doc.resolve(position).nodeAfter;
  if (!next) return " ";
  const isSpace = next.isText ? /^\s/u.test(next.text ?? "") : next.type.name === "hardBreak";
  return isSpace ? "" : " ";
}

/** Puts pills in place of `range`, and leaves the menu shut inside `dismissed`. */
export function insertPills(
  session: EditorSession,
  tracker: TriggerTracker,
  editor: Editor,
  {
    range,
    pills,
    trailingText,
    dismissed,
  }: {
    range: { from: number; to: number };
    pills: readonly Pill[];
    trailingText: string;
    dismissed: DismissedTriggerRange | null;
  },
) {
  const content = [
    ...pills.flatMap((attrs, index) => [
      ...(index > 0 ? [{ type: "text", text: " " }] : []),
      { type: "mention", attrs: { ...attrs } satisfies PromptEditorMentionAttrs },
    ]),
    ...(trailingText ? [{ type: "text", text: trailingText }] : []),
  ];
  tracker.apply(dismissed);
  session.quietly(() => {
    editor.chain().focus().deleteRange(range).insertContent(content).run();
  });
  session.report(null);
  session.settle((settled) => {
    tracker.applied();
    settled.commands.focus();
  });
}

/** Puts threads dropped from the sidebar in where they were let go. */
export function insertDroppedThreads(
  session: EditorSession,
  tracker: TriggerTracker,
  threads: readonly ExperimentalDroppedThreadMention[],
  x: number,
  y: number,
) {
  const { editor } = session;
  if (!editor || threads.length === 0) return;
  const at = editor.view.posAtCoords({ left: x, top: y })?.pos ?? editor.state.selection.to;
  insertPills(session, tracker, editor, {
    range: { from: at, to: at },
    pills: threads.map(({ threadId, label }) => ({
      mention: { kind: "thread", threadId, label },
      serializedText: `@thread:${threadId}`,
    })),
    trailingText: spaceAfter(editor.state.doc, at),
    dismissed: null,
  });
}
