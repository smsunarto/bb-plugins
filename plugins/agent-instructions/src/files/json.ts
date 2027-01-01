import { randomBytes } from "node:crypto";
import { lstat, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Atomically writes JSON to `destPath` using a random temp file in `tmpDir`. */
export async function writeJsonAtomic(
  destPath: string,
  tmpDir: string,
  value: unknown,
  options: { pretty?: boolean } = {},
): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  await mkdir(tmpDir, { recursive: true });
  const staged = join(tmpDir, `.json-tmp-${randomBytes(6).toString("hex")}`);
  const text = `${options.pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`;
  await writeFile(staged, text, "utf8");
  try {
    await rename(staged, destPath);
  } catch (error) {
    await unlink(staged).catch(() => undefined);
    throw error;
  }
}
