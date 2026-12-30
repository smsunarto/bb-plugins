import { expect, test } from "vite-plus/test";
import type { CatalogListing } from "../catalog/contract.ts";
import { linkedPath, skillLink } from "./links.ts";

test("a relative link names a file from the folder of the file it is in", () => {
  const from = "skills/changelog/references/tone.md";
  for (const [href, path] of [
    ["words.md", "skills/changelog/references/words.md"],
    ["./words.md#verbs", "skills/changelog/references/words.md"],
    ["../SKILL.md?plain=1", "skills/changelog/SKILL.md"],
    ["../../release/SKILL.md", "skills/release/SKILL.md"],
    ["my%20words.md", "skills/changelog/references/my words.md"],
    ["../../../AGENTS.md", "AGENTS.md"],
    ["../../../../secret.md", null],
    ["..%2f..%2f..%2f..%2fsecret.md", null],
    ["/etc/passwd", null],
    ["//example.com/a.md", null],
    ["#verbs", null],
    ["%E0%A4%A.md", null],
  ] as const)
    expect([href, linkedPath(from, href)]).toEqual([href, path]);
});

test("a link opens a skill's file only when the skill has it", () => {
  const file = (path: string) => ({ path, executable: false, size: 1, text: true });
  const catalog = {
    skills: [
      { name: "changelog", files: [file("SKILL.md"), file("references/tone.md")] },
      { name: "release", files: [file("SKILL.md")] },
    ],
  } as unknown as CatalogListing;
  const from = "skills/changelog/SKILL.md";
  expect(skillLink(catalog, from, "references/tone.md")).toEqual({
    page: "skill",
    name: "changelog",
    path: "references/tone.md",
  });
  expect(skillLink(catalog, from, "../release/SKILL.md")).toMatchObject({ name: "release" });
  expect(skillLink(catalog, "AGENTS.md", "skills/release/SKILL.md")).toMatchObject({
    name: "release",
  });
  for (const href of ["references/gone.md", "../gone/SKILL.md", "../../AGENTS.md", "../release"])
    expect(skillLink(catalog, from, href)).toBeNull();
  expect(skillLink(undefined, from, "references/tone.md")).toBeNull();
});
