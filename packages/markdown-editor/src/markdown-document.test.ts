import { describe, expect, it } from "vite-plus/test";
import { parseMarkdownDocument } from "./markdown-document";

describe("parseMarkdownDocument", () => {
  it("keeps an unparseable block in the body", () => {
    const content = "---\nnot: [closed\n---\nbody\n";
    expect(parseMarkdownDocument(content)).toEqual({
      frontmatter: "",
      body: content,
    });
  });

  it("accepts quoted, commented and block-scalar values, and refuses an unclosed quote", () => {
    for (const value of [
      '"Hello: world" # note',
      "'It''s fine'",
      "42 # note",
      ">\n  Folded\n  title",
    ])
      expect(parseMarkdownDocument(`---\ntitle: ${value}\n---\nbody\n`).body).toBe("body\n");
    const unclosed = '---\ntitle: "unclosed\n---\nbody\n';
    expect(parseMarkdownDocument(unclosed)).toEqual({ frontmatter: "", body: unclosed });
  });
});
