import { expect, test } from "vite-plus/test";
import { comparable, comparableLines, differingLines, withoutLine } from "./duplicate-lines.ts";

const LINE = "Use pnpm for every install in this repository.";

test("list marks, emphasis, spacing and case do not hide a repeat", () => {
  const same = [
    `- ${LINE}`,
    `2. ${LINE}`,
    `- [ ] **Use pnpm** for  every install in this repository.`,
  ];
  for (const line of same) expect(comparable(line)).toBe(comparable(LINE));
});

test("short lines, headings, tables and code are not compared", () => {
  expect(comparable("- Run the tests.")).toBeNull();
  expect(comparable("## Commits and branches in this repository")).toBeNull();
  expect([...comparableLines(`\`\`\`sh\n${LINE}\n\`\`\`\n- ${LINE}`).values()]).toEqual([LINE]);
});

test("removing a line leaves code blocks and one blank line alone", () => {
  const text = `# Notes\n\n${LINE}\n\n\`\`\`\n${LINE}\n\`\`\`\n`;
  expect(withoutLine(text, `- ${LINE}`)).toBe(`# Notes\n\n\`\`\`\n${LINE}\n\`\`\`\n`);
  expect(withoutLine("Nothing like it here.", LINE)).toBeNull();
});

test("differing lines count each side's own lines once", () => {
  expect(differingLines("a\nb\n\nc", "a\nb\nc\n")).toBe(0);
  expect(differingLines("a\nb\nc", "a\nx\nc\ny")).toBe(2);
});
