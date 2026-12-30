import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { FRAME_THEME_TOKENS } from "./frame";

const read = (path: string) =>
  readFileSync(new URL(`skills/inline-vis/${path}`, import.meta.url), "utf8");
const skill = read("SKILL.md");

describe("the inline-vis skill", () => {
  it("names exactly the theme variables a page gets", () => {
    const theme = skill.slice(skill.indexOf("## Use the theme"), skill.indexOf("## What a page"));
    const named = new Set(theme.match(/--[a-z0-9-]+/g));
    for (const [name] of FRAME_THEME_TOKENS) expect(named.has(name), name).toBe(true);
  });

  it("points to a file reference that is there", () => {
    const [, path] = /\]\((references\/[^)]+)\)/.exec(skill)!;
    expect(read(path!)).toContain('::inline-vis{source="thread-storage"');
  });

  it("describes this fork, not the built-in", () => {
    expect(skill).not.toContain("Writing visualization");
    expect(read("references/files.md")).not.toContain("button that opens it in the sidebar");
  });
});
