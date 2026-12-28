import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Archiving a thread takes it out of the user's list, so only the user settles
 * one. Text agents read may not tell them to; a Captain's crew is the
 * exception, archived by its Captain after the final report.
 */
const root = resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const agentText = execFileSync(
  "git",
  [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "plugins/*/instructions/*",
    "plugins/*/skills/*",
    "plugins/*/prompts/*",
  ],
  { cwd: root, encoding: "utf8" },
)
  .split("\n")
  .filter((file) => /\.(md|txt)$/.test(file));

test("no agent text outside Captain gives a command that archives a thread", () => {
  expect(agentText.length).toBeGreaterThan(50);
  const offenders = agentText
    .filter((file) => !file.startsWith("plugins/captain/"))
    .filter((file) => /thread archive\b|threads\.archive\b|archive --self\b/.test(read(file)));
  expect(offenders).toEqual([]);
});

test("Ship to main and the Landed card leave settling to the human", () => {
  const instructions = "plugins/source-control/instructions";
  expect(read(`${instructions}/ship-thread.md`)).toContain(
    "Leave the thread open: do not archive or settle it",
  );
  for (const file of ["source_control_share_landed", "source_control_share_landed.instructions"])
    expect(read(`${instructions}/tools/${file}.md`).replace(/\s+/g, " ")).toMatch(
      /do not archive (it|the thread) yourself unless the human asks/,
    );
});
