import { expect, test } from "vite-plus/test";
import { parse } from "yaml";
import { readField, splitFrontmatter, writeField } from "./frontmatter.ts";

const skill = (description: string) =>
  `---\nname: notes\n${description}\nallowed-tools:\n  - Bash\n# keep me\n---\n\nBody.\n`;

test("writing changes only the description, and YAML reads back what was typed", () => {
  const text = skill("description: >\n  Folded over\n  two lines");
  for (const typed of [
    "Short",
    "Has: a colon",
    'Says "hi"',
    "Line one\nline two",
    "yes",
    "# hash",
    "",
  ]) {
    const next = writeField(text, "description", typed);
    const front = parse(next.split("---")[1]!) as Record<string, unknown>;
    expect(front).toEqual({ name: "notes", description: typed, "allowed-tools": ["Bash"] });
    expect(next).toContain("# keep me");
    expect(splitFrontmatter(next).body).toBe("\nBody.\n");
    expect(readField(next, "description")).toBe(typed);
  }
});
