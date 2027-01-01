import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const ROOT = path.join(import.meta.dirname, "..");

/** Whether a file takes BB's `Markdown` from the SDK: by name, by alias, as a namespace, re-exported or loaded late. */
function takesMarkdown(source: string): boolean {
  const code = source.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, "");
  const sdk =
    /(?:import|export)\s+(?!type\b)((?:(?!\b(?:import|export)\b)[^;"'])*?)\s*from\s*["']@get-bb\/plugin-sdk\/app["']/g;
  return (
    /\b(?:import|require)\s*\(\s*["']@get-bb\/plugin-sdk\/app["']/.test(code) ||
    Array.from(code.matchAll(sdk), (match) => match[1] ?? "").some((names) =>
      /\*|\bMarkdown\b/.test(names),
    )
  );
}

describe("BB's Markdown", () => {
  it.each([
    'import { Markdown } from "@get-bb/plugin-sdk/app";',
    'import {\n  definePluginApp,\n  Markdown,\n} from "@get-bb/plugin-sdk/app";',
    'import { Markdown as Text } from "@get-bb/plugin-sdk/app";',
    'import * as sdk from "@get-bb/plugin-sdk/app";',
    'export { Markdown } from "@get-bb/plugin-sdk/app";',
    'export * from "@get-bb/plugin-sdk/app";',
    'const { Markdown } = await import("@get-bb/plugin-sdk/app");',
    'import {\n  useRpc, // the page\'s; "typed"\n  Markdown, // BB\'s own\n} from "@get-bb/plugin-sdk/app";',
  ])("is found in %j", (source) => {
    expect(takesMarkdown(source)).toBe(true);
  });

  it.each([
    'import { useRpc } from "@get-bb/plugin-sdk/app";',
    'import { Markdown } from "./elsewhere";\nimport { useRpc } from "@get-bb/plugin-sdk/app";',
    'import type { MarkdownProps } from "@get-bb/plugin-sdk/app";',
    '// import { Markdown } from "@get-bb/plugin-sdk/app";',
    'const a = 1; // import { Markdown } from "@get-bb/plugin-sdk/app";',
    'import {\n  useRpc, // not Markdown\n} from "@get-bb/plugin-sdk/app";',
  ])("is not found in %j", (source) => {
    expect(takesMarkdown(source)).toBe(false);
  });

  it("is blank until its chunk loads, so only `Prose` draws it", () => {
    const users = readdirSync(ROOT, { recursive: true, encoding: "utf8" })
      .filter(
        (file) =>
          /\.tsx?$/.test(file) && !/\.test\.tsx?$|(?:^|[\\/])(?:node_modules|dist)[\\/]/.test(file),
      )
      .filter((file) => takesMarkdown(readFileSync(path.join(ROOT, file), "utf8")));
    expect(users.map((file) => file.split(path.sep).join("/"))).toEqual([
      "src/app/components/content/display.tsx",
    ]);
  });
});
