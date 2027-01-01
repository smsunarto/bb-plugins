/** Item text with every element the editor draws, for typeset.test.ts. */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/app/app.css";
import PromptEditor from "../src/app/prompt-editor.tsx";

const LONG = "a cell with words enough to fill its line";
export const TEXT = `# One

Body with **bold**, \`code\` and [a link](https://example.com).

## Two

### Three

After three.

#### Four

##### Five

###### Six

- first
- second
  - nested
    - deeper

1. one
2. two

- [ ] open
- [x] done

> Quoted
>
> twice

\`\`\`
${"const wide = 1; ".repeat(20)}
\`\`\`

---

## After a rule

| Name | ${"Header column | ".repeat(6)}
| --- | ${"--- | ".repeat(6)}
| ${`${LONG} | `.repeat(7)}

Last.
`;

declare global {
  interface Window {
    show: (text: string) => void;
    markdown: string;
  }
}

function Page() {
  const [value, setValue] = useState(TEXT);
  useEffect(() => {
    window.markdown = value;
    window.show = setValue;
  }, [value]);
  return (
    <PromptEditor
      placeholders={false}
      className="ai-text"
      aria-label="Text"
      mode="rich"
      placeholder="Write here"
      value={value}
      onChange={setValue}
    />
  );
}
createRoot(document.getElementById("root")!).render(<Page />);
