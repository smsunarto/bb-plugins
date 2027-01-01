import { expect, test } from "vite-plus/test";
import { splitHeadings } from "./headings.ts";

const names = (text: string) => splitHeadings(text).map(({ name }) => name);

test("a document splits at its top headings", () => {
  expect(
    splitHeadings("Hello.\n\n## Commits\n\nSmall.\n\n### Size\n\nTiny.\n## Tests\nRun them."),
  ).toEqual([
    { name: null, text: "Hello." },
    { name: "Commits", text: "Small.\n\n### Size\n\nTiny." },
    { name: "Tests", text: "Run them." },
  ]);
});

test("a lone title does not swallow the sections below it", () => {
  expect(names("# Global\n\nHi.\n\n## One\n\na\n\n## Two\n\nb")).toEqual(["Global", "One", "Two"]);
});

test("a heading inside a code block is text", () => {
  expect(names("## Real\n\n```sh\n# not a heading\n## nor this\n```\n")).toEqual(["Real"]);
  expect(splitHeadings("Only prose.")).toEqual([{ name: null, text: "Only prose." }]);
});
