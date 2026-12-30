import { expect, test } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Archiving a thread takes it out of the user's list, so only the user settles
 * one. Text agents read may not tell them to; a Captain's crew is the
 * exception, archived by its Captain after the final report. Source Control's
 * server test checks the same of its tools as they are registered.
 */
const root = resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const listed = (...paths: string[]) =>
  execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", ...paths], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file !== "" && !file.startsWith("plugins/captain/"));

test("no agent text gives a command that archives a thread", () => {
  const files = listed(
    "plugins/*/instructions/*",
    "plugins/*/skills/*",
    "plugins/*/prompts/*",
    ".agents/skills/*",
  ).filter((file) => /\.(md|txt)$/.test(file));
  expect(files.some((file) => file.startsWith(".agents/skills/"))).toBe(true);
  expect(files.length).toBeGreaterThan(100);
  // `"$TB"` is a test instance's own CLI, whose threads are fixtures.
  const command = /(?<!"\$TB" )thread archive\b|threads\.archive\b|archive --self\b/;
  expect(files.filter((file) => command.test(read(file)))).toEqual([]);
});

test("no plugin RPC is described as archiving or settling the calling agent's thread", () => {
  const descriptions = listed("plugins/*.ts")
    .filter((file) => !/\.test\.ts$|\.node\.ts$/.test(file))
    .flatMap((file) => read(file).match(/experimental_description:\s*(["'`]).*?\1,?\n/gs) ?? []);
  expect(descriptions.length).toBeGreaterThan(50);
  const tells = /\b(archive|settle)s? (the|this|its|their|your)( own)? thread\b/i;
  expect(descriptions.filter((text) => tells.test(text))).toEqual([]);
  expect(descriptions.join()).toContain("land the work on the default branch and leave the thread");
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
