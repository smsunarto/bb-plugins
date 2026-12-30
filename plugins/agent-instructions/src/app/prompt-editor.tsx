import { MarkdownEditor, type MarkdownEditorProps } from "@bb-plugins/markdown-editor";
import { highlightMatches } from "@bb-plugins/markdown-editor/highlight";

const PLACEHOLDER = /{{\s*[a-zA-Z][a-zA-Z0-9_]*\s*}}/g;

/** The same deferred editor in every file. Only plugin prompts highlight `{{name}}`. */
export default function PromptEditor({
  placeholders,
  ...props
}: MarkdownEditorProps & { placeholders: boolean }) {
  return (
    <MarkdownEditor
      {...props}
      onEditor={(editor) => {
        if (placeholders && editor !== null)
          highlightMatches(editor, PLACEHOLDER, "ai-placeholder");
      }}
    />
  );
}
