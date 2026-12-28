import { MarkdownEditor, type MarkdownEditorProps } from "@bb-plugins/markdown-editor";
import { highlightMatches } from "@bb-plugins/markdown-editor/highlight";

const PLACEHOLDER = /{{\s*[a-zA-Z][a-zA-Z0-9_]*\s*}}/g;

/** The Markdown editor with each `{{name}}` a plugin's code fills in highlighted where it stands. */
export default function PromptEditor(props: MarkdownEditorProps) {
  return (
    <MarkdownEditor
      {...props}
      onEditor={(editor) => {
        if (editor !== null) highlightMatches(editor, PLACEHOLDER, "ai-placeholder");
      }}
    />
  );
}
