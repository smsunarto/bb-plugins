import { MarkdownEditor, type MarkdownEditorProps } from "@bb-plugins/markdown-editor";
import { highlightMatches } from "@bb-plugins/markdown-editor/highlight";
import "./typeset.css";

const PLACEHOLDER = /{{\s*[a-zA-Z][a-zA-Z0-9_]*\s*}}/g;

const TYPESET = { attributes: { class: "ai-typeset" } };

/** The same deferred editor in every file. Only plugin prompts highlight `{{name}}`. */
export default function PromptEditor({
  placeholders,
  ...props
}: MarkdownEditorProps & { placeholders: boolean }) {
  return (
    <MarkdownEditor
      {...props}
      // Instead of the editor's own prose class, which bb Monokai sets to the chat's type.
      editorProps={TYPESET}
      onEditor={(editor) => {
        if (placeholders && editor !== null)
          highlightMatches(editor, PLACEHOLDER, "ai-placeholder");
      }}
    />
  );
}
