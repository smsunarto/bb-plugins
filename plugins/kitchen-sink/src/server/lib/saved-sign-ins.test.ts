import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vite-plus/test";
import { fileSignIns } from "./saved-sign-ins.ts";

/** A made-up account. */
const EMAIL = ["first", "example.invalid"].join("@");

async function saved() {
  const root = await mkdtemp(join(tmpdir(), "sign-ins-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return { store: fileSignIns(() => root), dir: join(root, "antigravity-sign-ins") };
}

test("a damaged file is not taken for a missing one", async () => {
  const { store, dir } = await saved();
  expect(await store.read(EMAIL)).toBeNull();
  await store.write(EMAIL, "value");
  expect(await store.read(EMAIL)).toBe("value");
  const [file] = await readdir(dir);
  await writeFile(join(dir, file!), "{ damaged");
  expect(await store.read(EMAIL)).toBe("");
});

test("a file that can't be read is an error that names no account", async () => {
  if (process.getuid?.() === 0) return;
  const { store, dir } = await saved();
  await store.write(EMAIL, "value");
  const [file] = await readdir(dir);
  await chmod(join(dir, file!), 0);
  const error = await store.read(EMAIL).catch((cause: unknown) => cause);
  expect(String(error)).toBe("Error: Couldn't read a saved sign-in (EACCES)");
});
