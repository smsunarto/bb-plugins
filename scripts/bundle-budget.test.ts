import { afterEach, expect, test } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleBytes, checkBudget } from "./bundle-budget";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function build(meta: object) {
  const dir = mkdtempSync(join(tmpdir(), "budget-"));
  dirs.push(dir);
  writeFileSync(join(dir, "app.meta.json"), JSON.stringify(meta));
  writeFileSync(join(dir, "app.js"), "💡");
  writeFileSync(join(dir, "shared.js"), "shared");
  writeFileSync(join(dir, "lazy.js"), "lazy");
  return dir;
}

test("counts bytes of each declared chunk once and defers only non-entry chunks", () => {
  const chunks = ["shared.js", "lazy.js"];
  expect(bundleBytes(build({ chunks, entryChunks: ["shared.js"] }))).toEqual({
    initial: 10,
    total: 14,
  });
  expect(bundleBytes(build({ chunks }))).toEqual({ initial: 14, total: 14 });
  expect(bundleBytes(build({}))).toEqual({ initial: 4, total: 4 });
});

test("fails closed on missing chunks or inconsistent entry metadata", () => {
  expect(() => bundleBytes(build({ chunks: ["absent.js"] }))).toThrow();
  expect(() => bundleBytes(build({ entryChunks: ["unknown.js"] }))).toThrow();
});

test("a lazy chunk can exceed the total budget independently of startup", () => {
  const bytes = { initial: 1000, total: 2_000_000 };
  expect(checkBudget("dotfiles", bytes)).toEqual([expect.stringContaining("total JS")]);
  expect(checkBudget("dotfiles", { ...bytes, initial: 2_000_000 })).toHaveLength(2);
  expect(checkBudget("new-plugin", { initial: 1, total: 1 })).toHaveLength(1);
});
