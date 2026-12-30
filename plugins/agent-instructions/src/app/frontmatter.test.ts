import { expect, test } from "vite-plus/test";
import { parse } from "yaml";
import { readField, splitFrontmatter, writeField } from "./frontmatter.ts";

const skill = (description: string) =>
  `---\nname: notes\n${description}\nallowed-tools:\n  - Bash\n# keep me\n---\n\nBody.\n`;

test("a description reads the same as YAML does, however it is written", () => {
  for (const written of [
    "description: Write notes. Use when a version ships.",
    'description: "Quotes: \\"yes\\""',
    "description: 'It''s here'",
    "description: >\n  Folded over\n  two lines",
    "description: >-\n  Folded over\n  two lines",
    "description: plain text\n  carried over",
  ]) {
    const text = skill(written);
    const { description } = parse(text.split("---")[1]!) as { description: string };
    expect(readField(text, "description")).toBe(description.trim());
  }
});

test("a form it can't read is left to the raw text", () => {
  for (const written of [
    "description: &a text",
    "description: text # note",
    "description: [a, b]",
  ]) {
    expect(readField(skill(written), "description")).toBeNull();
    expect(writeField(skill(written), "description", "new")).toBe(skill(written));
  }
  expect(readField("No frontmatter.", "description")).toBeNull();
});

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
