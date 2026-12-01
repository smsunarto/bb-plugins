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
import { run } from "./data";
import { useT } from "../../shared/i18n/react";
import "./Prose.css";

/** The description, saving into the task's notes. It takes only the notes, so an edit to the title doesn't redraw it. */
export const Notes = memo(function Notes({
  id,
  notes,
  editorRef,
}: {
  id: string;
  notes: string;
  editorRef: { current: Editor | null };
}): ReactElement {
  const t = useT();
  const saved = useRef(notes),
    queued = useRef<string | null>(null),
    timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const value = queued.current;
    queued.current = null;
    if (value === null || value === saved.current) return;
    saved.current = value;
    void run({ kind: "updateTask", id, patch: { notes: value } }).catch(() => undefined);
  }, [id]);
  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({ link: { openOnClick: false, autolink: true } }),
        TaskList,
        TaskItem.configure({ nested: true }),
        Placeholder.configure({ placeholder: t("tasks.detail.descriptionHint") }),
      ],
      content: notesDocument(notes),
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
        queued.current = storedNotes(e.getJSON());
        clearTimeout(timer.current);
        timer.current = setTimeout(flush, 400);
      },
      onBlur: () => flush(),
    },
    [id],
  );
  useEffect(() => {
    editorRef.current = editor;
    return () => {
      if (editorRef.current === editor) editorRef.current = null;
    };
  }, [editor, editorRef]);
  // Leaving the task (or the page) saves what the debounce still holds.
  useEffect(() => flush, [flush]);
  useEffect(() => {
    if (!editor || editor.isFocused || queued.current !== null || notes === saved.current) return;
    saved.current = notes;
    editor.commands.setContent(notesDocument(notes), { emitUpdate: false });
  }, [editor, notes]);
  if (!editor)
    return (
      <div className="docs-prose tp-notes" aria-label={t("tasks.detail.description")}>
        <p className="is-editor-empty" data-placeholder={t("tasks.detail.descriptionHint")} />
      </div>
    );
  return <EditorContent editor={editor} />;
});
