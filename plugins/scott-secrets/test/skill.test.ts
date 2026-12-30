import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";

const root = new URL("../", import.meta.url);
const skill = readFileSync(new URL("skills/secrets/SKILL.md", root), "utf8");
const source = readdirSync(new URL("src/", root), { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".ts"))
  .map((path) => readFileSync(new URL(`src/${path}`, root), "utf8"))
  .join("\n");

it("the skill names only flags, errors and the plugin ID this fork has", () => {
  const flags = new Set(skill.match(/(?<=\s|`)--(?!noconfirm)[a-z][a-z-]+/g));
  expect([...flags].sort()).toEqual([
    "--describe",
    "--host",
    "--purpose",
    "--timeout",
    "--write-env",
  ]);
  for (const flag of flags) {
    const camel = flag.slice(2).replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
    expect(source.includes(flag) || source.includes(camel), flag).toBe(true);
  }
  for (const code of skill.match(/`sudo_[a-z_]+`/g)!) expect(source).toContain(code.slice(1, -1));
  expect(skill).toContain('pluginId: "scott-secrets"');
});
