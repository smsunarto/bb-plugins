import type { ComposerAttachment, ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";
import { closeHistory } from "@tiptap/pm/history";
import type { Editor } from "@tiptap/react";
import { nanoid } from "nanoid";
import { useCallback, useState } from "react";
import { attachmentHistoryTransaction } from "../editor/attachment-history";
import { useLatest } from "../useLatest";
import { useComposerHandle, useEditorSession } from "./composer-handle";

type AttachmentConfig = NonNullable<ExperimentalComposerInput["attachments"]>;
type Attachments = readonly ComposerAttachment[];

/** One attach or removal, which Undo and Redo in the editor take back and repeat. */
interface HistoryEntry {
  /** Null until the upload is done. */
  attachments: Attachments | null;
  draftKey: string;
  /** Where each attachment was when it last left the draft. */
  positions: number[];
  present: boolean;
}

function uniqueName(name: string, taken: ReadonlySet<string>): string {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  for (let index = 2; taken.has(candidate); index += 1) {
    candidate = `${stem} ${index}${extension}`;
  }
  return candidate;
}

function withUniqueNames(files: readonly File[], existing: Iterable<string>): File[] {
  const taken = new Set(existing);
  return files.map((file) => {
    const name = uniqueName(file.name, taken);
    taken.add(name);
    if (name === file.name) return file;
    return new File([file], name, { type: file.type, lastModified: file.lastModified });
  });
}

function recordInEditor({ view }: Editor, id: string, present: boolean): void {
  view.dispatch(attachmentHistoryTransaction(view.state.tr, id, present));
  view.dispatch(closeHistory(view.state.tr));
}

/**
 * Attaches and removes files, each as a step of the editor's history. `onChange` hears of every
 * change to them that is not bb's own.
 */
export function useAttachments(config: AttachmentConfig, onChange: () => void) {
  const session = useEditorSession();
  const composer = useComposerHandle();
  const latest = useLatest({ config, onChange });
  const [history] = useState(() => new Map<string, HistoryEntry>());

  const takeOut = useCallback(
    (entry: HistoryEntry, attachments: Attachments) => {
      const { items = [], onUpdate } = latest.current.config;
      if (!onUpdate || attachments.length === 0) return;
      const paths = new Set(attachments.map(({ path }) => path));
      entry.positions = attachments.map(({ path }) =>
        items.findIndex((item) => item.path === path),
      );
      onUpdate((current) => current.filter((item) => !paths.has(item.path)));
    },
    [latest],
  );

  const putBack = useCallback(
    (entry: HistoryEntry, attachments: Attachments) => {
      const { onUpdate } = latest.current.config;
      if (!onUpdate || attachments.length === 0) return;
      const paths = new Set(attachments.map(({ path }) => path));
      const placed = attachments
        .map((attachment, index) => ({ attachment, at: entry.positions[index] ?? -1 }))
        .sort((left, right) => left.at - right.at);
      onUpdate((current) => {
        const next = current.filter((item) => !paths.has(item.path));
        for (const { attachment, at } of placed) {
          next.splice(at < 0 ? next.length : Math.min(at, next.length), 0, attachment);
        }
        return next;
      });
    },
    [latest],
  );

  /** Undo or Redo in the editor reached the step `id`. */
  const setPresence = useCallback(
    (id: string, present: boolean) => {
      const entry = history.get(id);
      if (!entry || entry.present === present || entry.draftKey !== composer.key) return;
      latest.current.onChange();
      entry.present = present;
      if (entry.attachments === null) return;
      if (present) putBack(entry, entry.attachments);
      else takeOut(entry, entry.attachments);
    },
    [composer, history, latest, putBack, takeOut],
  );

  /** `record` puts the step in the editor's history when there is more to it than the files. */
  const attach = useCallback(
    (files: readonly File[], record?: (id: string, editor: Editor) => void) => {
      const { items = [], pendingUploads = [], onAttachFiles } = latest.current.config;
      if (!onAttachFiles || files.length === 0) return;
      const id = nanoid();
      const entry: HistoryEntry = {
        attachments: null,
        draftKey: composer.key,
        positions: [],
        present: true,
      };
      history.set(id, entry);
      const { editor } = session;
      if (editor) {
        if (record) record(id, editor);
        else recordInEditor(editor, id, true);
      }
      latest.current.onChange();
      const names = [...items.map(({ name }) => name), ...pendingUploads.map((u) => u.file.name)];
      void onAttachFiles(withUniqueNames(files, names)).then(
        (added) => {
          entry.attachments = added;
          if (!entry.present) takeOut(entry, added);
          return undefined;
        },
        () => latest.current.onChange(),
      );
    },
    [composer, history, latest, session, takeOut],
  );

  const remove = useCallback(
    (path: string) => {
      const attachment = latest.current.config.items?.find((item) => item.path === path);
      if (!attachment) return;
      latest.current.onChange();
      const id = nanoid();
      const entry: HistoryEntry = {
        attachments: [attachment],
        draftKey: composer.key,
        positions: [],
        present: false,
      };
      history.set(id, entry);
      takeOut(entry, [attachment]);
      if (session.editor) recordInEditor(session.editor, id, false);
    },
    [composer, history, latest, session, takeOut],
  );

  return { attach, remove, setPresence };
}
export type AttachmentActions = ReturnType<typeof useAttachments>;
