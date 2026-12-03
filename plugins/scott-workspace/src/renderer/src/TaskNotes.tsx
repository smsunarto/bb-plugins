// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/TaskNotes.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// A task's description: a Tiptap editor saving the task's notes as Tiptap JSON, as yoji's does. yoji builds it from its
// Documents editor (slash menu, format bubble, image uploads, task mentions); those come with the Docs phase, so this
// one carries the same document schema's core: paragraphs, headings, lists, checklists, quotes, code, links.
import { memo, useCallback, useEffect, useRef, type ReactElement } from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import { Placeholder } from "@tiptap/extension-placeholder";
import { TaskList } from "@tiptap/extension-task-list";
import { TaskItem } from "@tiptap/extension-task-item";
import { notesDocument, storedNotes } from "../../shared/documentContent";
import { SaveState } from "./SaveState";
import { draftOf, edit, flush, reopen, shownOf, useDraft, type Shown } from "./saver";
import { useLocked } from "./data";
import { useT } from "../../shared/i18n/react";
import "./Prose.css";

/**
 * The description, saving into the task's notes. It takes only the notes and their version, so an edit to the title
 * doesn't redraw it.
 */
export const Notes = memo(function Notes({
  id,
  notes,
  version,
  editorRef,
}: {
  id: string;
  notes: string;
  version: string | undefined;
  editorRef: { current: Editor | null };
}): ReactElement {
  const t = useT();
  // The saver keeps what was typed until the server confirms it; `shown` is the description the editor holds.
  const hasDraft = useDraft(id, "notes", (d) => d !== undefined);
  const shown = useRef(draftOf(id, "notes")?.notes ?? notes),
    current = useRef(notes);
  // What the editor shows, with its version or the draft it holds: what the next change is typed over.
  const base = useRef<Shown>(shownOf(id, "notes"));
  current.current = notes;
  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({ link: { openOnClick: false, autolink: true } }),
        TaskList,
        TaskItem.configure({ nested: true }),
        Placeholder.configure({ placeholder: t("tasks.detail.descriptionHint") }),
      ],
      content: notesDocument(shown.current),
      editorProps: {
        attributes: {
          class: "docs-prose tp-notes",
          role: "textbox",
          "aria-label": t("tasks.detail.description"),
          "aria-multiline": "true",
          spellcheck: "true",
        },
      },
      onUpdate: ({ editor: e }) => {
        // Typed over what the editor showed, even when another window has saved since: the server decides by version.
        shown.current = storedNotes(e.getJSON());
        base.current = edit(id, "notes", shown.current, base.current) ?? base.current;
      },
      onBlur: () => flush(id, "notes"),
    },
    [id],
  );
  // An Undo or Redo of this task is out: the description takes no typing until it's answered.
  const locked = useLocked(id);
  useEffect(() => {
    if (editor && editor.isEditable === locked) editor.setEditable(!locked, false);
  }, [editor, locked]);
  useEffect(() => {
    editorRef.current = editor;
    return () => {
      if (editorRef.current === editor) editorRef.current = null;
    };
  }, [editor, editorRef]);
  // Leaving the task (or the page) sends what's still waiting for a pause; a draft left from before is sent, dropped or
  // asked about.
  useEffect(() => {
    reopen(id, "notes");
    return () => flush(id, "notes");
  }, [id]);
  // A description changed elsewhere shows here, unless this page holds a draft of its own.
  const show = useCallback(() => {
    if (!editor) return;
    base.current = shownOf(id, "notes");
    if (shown.current === current.current) return;
    shown.current = current.current;
    editor.commands.setContent(notesDocument(current.current), { emitUpdate: false });
  }, [editor, id]);
  useEffect(() => {
    if (editor && !editor.isFocused && !hasDraft) show();
  }, [editor, notes, version, hasDraft, show]);
  // A draft that arrives after the editor opened (taken over from a closed tab) shows here, unless typing is under way.
  const typed = useDraft(id, "notes", (d) => d?.notes);
  useEffect(() => {
    if (!editor || editor.isFocused || typed === undefined || typed === shown.current) return;
    shown.current = typed;
    base.current = shownOf(id, "notes");
    editor.commands.setContent(notesDocument(typed), { emitUpdate: false });
  }, [editor, id, typed]);
  const state = <SaveState id={id} field="notes" onTheirs={show} />;
  if (!editor)
    return (
      <div className="docs-prose tp-notes" aria-label={t("tasks.detail.description")}>
        <p className="is-editor-empty" data-placeholder={t("tasks.detail.descriptionHint")} />
      </div>
    );
  return (
    <>
      <EditorContent editor={editor} />
      {state}
    </>
  );
});
