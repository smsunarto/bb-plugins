import { useEffect, useLayoutEffect, useRef, type ReactElement } from "react";
import { minimalSetup } from "codemirror";
import { Annotation, Compartment, EditorState, StateEffect, Text } from "@codemirror/state";
import {
  EditorView,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import {
  HighlightStyle,
  LanguageDescription,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { languages } from "./editor-languages.ts";
import type { RepoPath } from "./route.ts";

export interface WorkingFileEditorProps {
  readonly path: RepoPath;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly onSave: () => void;
  readonly lineWrap?: boolean;
}

const externalChange = Annotation.define<boolean>();
const separator = new Compartment();
const lineEnding = (value: string) => (value.includes("\r\n") ? "\r\n" : "\n");
/**
 * What a dotfile editor needs, without `basicSetup`'s autocompletion, lint,
 * folding, and search panels. `minimalSetup` brings undo history, the default
 * and history keymaps, drawn selections, and special-character highlighting.
 */
const editingSetup = [
  minimalSetup,
  lineNumbers(),
  highlightActiveLine(),
  highlightActiveLineGutter(),
  dropCursor(),
  indentOnInput(),
  bracketMatching(),
  // CodeMirror keeps mounted style modules for the life of the document.
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: tags.keyword, color: "var(--ansi-13, var(--foreground))" },
      {
        tag: [tags.string, tags.number, tags.bool],
        color: "var(--ansi-11, var(--foreground))",
      },
      { tag: [tags.propertyName, tags.variableName], color: "var(--foreground)" },
      { tag: tags.comment, color: "var(--muted-foreground)" },
    ]),
  ),
];
const editorTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--background)", color: "var(--foreground)" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono, monospace)", fontSize: "12px" },
  ".cm-content": {
    paddingBottom: "max(1rem, var(--plugin-page-bottom-inset, env(safe-area-inset-bottom, 0px)))",
  },
  // iOS zooms the page into a focused field under 16px and stays zoomed.
  "@media (max-width: 767px) and (pointer: coarse)": { ".cm-scroller": { fontSize: "16px" } },
  ".cm-gutters": {
    backgroundColor: "var(--background)",
    color: "var(--muted-foreground)",
    borderColor: "var(--border)",
  },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--muted)" },
  ".cm-cursor": { borderLeftColor: "var(--foreground)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "var(--accent)",
  },
});

/**
 * Source editing for every file, Markdown included: Markdown gets CodeMirror's
 * Markdown language rather than a rich-text editor, which kept ~600 KB of
 * TipTap in the startup bundle.
 */
export function WorkingFileEditor({
  path,
  value,
  onChange,
  onSave,
  lineWrap = false,
}: WorkingFileEditorProps): ReactElement {
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // Keep the text already emitted to React so its echo doesn't serialize the document again.
  const editorText = useRef(value);
  const callbacks = useRef({ value, onChange, onSave });
  useLayoutEffect(() => {
    callbacks.current = { value, onChange, onSave };
  }, [value, onChange, onSave]);

  useEffect(() => {
    if (!container.current) return;
    editorText.current = callbacks.current.value;
    const editor = new EditorView({
      parent: container.current,
      state: EditorState.create({
        doc: callbacks.current.value,
        extensions: [
          editingSetup,
          ...(lineWrap ? [EditorView.lineWrapping] : []),
          separator.of(EditorState.lineSeparator.of(lineEnding(callbacks.current.value))),
          editorTheme,
          EditorView.contentAttributes.of({ "aria-label": `Edit ${path}` }),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                callbacks.current.onSave();
                return true;
              },
            },
          ]),
          EditorView.domEventHandlers({
            blur: () => {
              callbacks.current.onSave();
            },
          }),
          EditorView.updateListener.of((update) => {
            if (
              update.docChanged &&
              !update.transactions.some((tr) => tr.annotation(externalChange))
            ) {
              editorText.current = update.state.sliceDoc();
              callbacks.current.onChange(editorText.current);
            }
          }),
        ],
      }),
    });
    view.current = editor;
    let disposed = false;
    const language = LanguageDescription.matchFilename(languages, path);
    if (language)
      void language.load().then((support) => {
        if (!disposed) editor.dispatch({ effects: StateEffect.appendConfig.of(support) });
        return undefined;
      });
    return () => {
      disposed = true;
      view.current = null;
      editor.destroy();
    };
  }, [path, lineWrap]);

  useEffect(() => {
    const editor = view.current;
    if (editor && editorText.current !== value) {
      editorText.current = value;
      const next = lineEnding(value);
      // CodeMirror parses string inserts with the old separator, before
      // applying effects. Supply the replacement as logical lines instead.
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: Text.of(value.split(next)) },
        effects: separator.reconfigure(EditorState.lineSeparator.of(next)),
        annotations: externalChange.of(true),
      });
    }
  }, [value]);
  return <div ref={container} className="min-h-0 flex-1 overflow-hidden" />;
}
