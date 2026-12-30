import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Saved agy sign-ins, one per email. Values are opaque agy payloads. */
export type SavedSignIns = {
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
  const dir = async () => {
    const path = join(directory(), "antigravity-sign-ins");
    await mkdir(path, { recursive: true, mode: 0o700 });
    return path;
  };
  const file = async (email: string) => join(await dir(), `${encodeURIComponent(email)}.json`);

  async function read(email: string): Promise<string | null> {
    try {
      const parsed: unknown = JSON.parse(await readFile(await file(email), "utf8"));
      const value = (parsed as { value?: unknown } | null)?.value;
      return typeof value === "string" && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  return {
    read,
    async write(email, value) {
      const path = await file(email);
      const temp = `${path}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify({ value }), { mode: 0o600 });
      await rename(temp, path);
      if ((await read(email)) !== value) throw new Error(`Couldn't save the sign-in for ${email}`);
    },
    async remove(email) {
      await rm(await file(email), { force: true });
    },
  };
}
