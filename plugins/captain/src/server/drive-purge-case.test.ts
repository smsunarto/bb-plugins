import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { listOutside, purgeFolders } from "./drive-purge.ts";

/**
 * A disk that ignores case, as macOS has by default: below `root`, a path leads to the
 * entry with that name in any case. `readdir` still gives the names as they were made.
 */
const disk = vi.hoisted(() => {
  const state = {
    root: "",
    names: (_folder: string): string[] => [],
    fold: (path: unknown): unknown => {
      if (state.root === "" || typeof path !== "string" || !path.startsWith(`${state.root}/`))
        return path;
      let at = state.root;
      for (const part of path.slice(at.length + 1).split("/")) {
        const same = state.names(at).find((name) => name.toLowerCase() === part.toLowerCase());
        at = `${at}/${same ?? part}`;
      }
      return at;
    },
    /** `module` with its functions that take a path given the folded one. */
    folding: <T extends object>(module: T, functions: readonly (keyof T)[]): T => {
      const folded = { ...module };
      for (const name of functions) {
        const actual = module[name] as (...args: unknown[]) => unknown;
        const wrapped = (path: unknown, ...rest: unknown[]) => actual(state.fold(path), ...rest);
        folded[name] = Object.assign(wrapped, actual) as T[keyof T];
      }
      return folded;
    },
  };
  return state;
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  disk.names = (folder) => {
    try {
      return actual.readdirSync(folder);
    } catch {
      return [];
    }
  };
  const folded = disk.folding(actual, ["lstatSync", "unlinkSync", "rmdirSync"]);
  const native = (path: string) => actual.realpathSync.native(disk.fold(path) as string);
  return { ...folded, realpathSync: Object.assign(actual.realpathSync.bind(null), { native }) };
});
vi.mock("node:fs/promises", async (original) =>
  disk.folding(await original<typeof import("node:fs/promises")>(), ["lstat", "open", "readdir"]),
);

test("on a disk that ignores case, Tmp and CREW are not tmp and crew", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "captain-case-")));
  onTestFinished(() => {
    disk.root = "";
    fs.rmSync(root, { recursive: true, force: true });
  });
  const drive = join(root, "drive");
  fs.mkdirSync(join(root, "outside"));
  fs.mkdirSync(join(drive, "CREW"), { recursive: true });
  fs.writeFileSync(join(drive, "CREW/a.md"), "a");
  fs.symlinkSync("../outside", join(drive, "Tmp"));
  disk.root = root;
  expect(fs.lstatSync(join(drive, "tmp")).isSymbolicLink()).toBe(true);

  const purge = () =>
    purgeFolders(drive, {
      remove: true,
      now: Date.now() + 4 * 24 * 60 * 60_000,
      holdsOpenKey: () => false,
      check: () => {},
      descriptors: null,
    });
  const { total, failed } = await purge();
  expect([total.files, failed]).toEqual([0, []]);
  expect(fs.readdirSync(drive).sort()).toEqual(["CREW", "Tmp"]);
  expect(fs.existsSync(join(drive, "CREW/a.md"))).toBe(true);
  const outside = await listOutside(drive, () => {}, null);
  expect(outside.map(({ path, files }) => [path, files])).toEqual([
    ["CREW", 1],
    [".", 1],
  ]);

  // The exact name still counts.
  fs.renameSync(join(drive, "CREW"), join(drive, "crew"));
  expect((await purge()).total.files).toBe(1);
  expect(fs.readdirSync(join(drive, "crew"))).toEqual([]);
});
