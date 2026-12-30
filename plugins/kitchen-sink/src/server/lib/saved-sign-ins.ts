import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Saved agy sign-ins, one per email. Values are opaque agy payloads. */
export type SavedSignIns = {
  /** Null when none is saved; an empty string for a file that holds no usable value. */
  read(email: string): Promise<string | null>;
  /** Resolves only once the value reads back intact. */
  write(email: string, value: string): Promise<void>;
  remove(email: string): Promise<void>;
};

/**
 * 0600 files in the plugin's own 0700 directory. Not the keyring: on Dev PC's
 * gnome-keyring, items written with `secret-tool` lost their secrets when
 * other items were written (2026-12-18).
 */
export function fileSignIns(directory: () => string): SavedSignIns {
  const dir = () => join(directory(), "antigravity-sign-ins");
  const file = (email: string) => join(dir(), `${encodeURIComponent(email)}.json`);

  /** The file's name holds the address, so a file error keeps only its code. */
  const failure = (what: string, error: unknown) =>
    new Error(`${what} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);

  async function read(email: string): Promise<string | null> {
    let text: string;
    try {
      text = await readFile(file(email), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw failure("Couldn't read a saved sign-in", error);
    }
    try {
      const value = (JSON.parse(text) as { value?: unknown } | null)?.value;
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  }

  return {
    read,
    async write(email, value) {
      const temp = join(dir(), `${randomUUID()}.tmp`);
      try {
        await mkdir(dir(), { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify({ value }), { flag: "wx", mode: 0o600, flush: true });
        await rename(temp, file(email));
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw failure("Couldn't save the sign-in", error);
      }
      if ((await read(email)) !== value) throw new Error("Couldn't save the sign-in");
    },
    async remove(email) {
      try {
        await rm(file(email), { force: true });
      } catch (error) {
        throw failure("Couldn't remove the saved sign-in", error);
      }
    },
  };
}
