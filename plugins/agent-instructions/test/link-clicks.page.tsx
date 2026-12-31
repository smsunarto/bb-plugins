/** The rich editor with links, for link-clicks.test.ts. `opened` lists what clicks opened. */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MarkdownEditor } from "@bb-plugins/markdown-editor";

const VALUE =
  "Read [the release notes](https://example.com/notes) first.\n\nThen [tone](references/tone.md) and ![x](data:image/gif;base64,R0lGODlhAQABAAAAACw=).\n\nPlain words here.\n";

declare global {
  interface Window {
    opened: [string, boolean][];
    markdown: string;
  }
}
window.opened = [];

function Page() {
  const [value, setValue] = useState(VALUE);
  useEffect(() => {
    window.markdown = value;
  }, [value]);
  return (
    <MarkdownEditor
      aria-label="Text"
      mode="rich"
      value={value}
      onChange={setValue}
      readOnly={location.hash === "#read-only"}
      onOpenLink={(href, relative) => window.opened.push([href, relative])}
    />
  );
}
createRoot(document.getElementById("root")!).render(<Page />);
