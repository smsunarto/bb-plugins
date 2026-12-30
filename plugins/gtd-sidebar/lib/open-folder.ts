// Shows a folder in the file manager of the machine this runs on. The host
// entry is its only caller, so it runs on whichever machine the server picked.
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import * as z from "zod";

const resultSchema = z.enum(["opened", "missing", "noDesktop", "failed"]);
export type OpenFolderResult = z.infer<typeof resultSchema>;

export const folderHostContract = defineRpcContract({
  openFolder: {
    input: z.object({ path: z.string().min(1) }).strict(),
    output: z.object({ result: resultSchema }).strict(),
  },
});

/** The program and arguments that show `path`. It never passes through a shell. */
export function openCommand(platform: NodeJS.Platform, path: string): [string, ...string[]] {
  // Finder by name, as bb's own Finder target does, whatever app opens folders by default.
  if (platform === "darwin") return ["open", "-a", "Finder", path];
  return ["xdg-open", path];
}

/** Some file managers stay in the foreground: one still running by then has opened. */
const SETTLE_MS = 2_000;

export async function openFolder(
  path: string,
  { platform = process.platform, env = process.env } = {},
): Promise<OpenFolderResult> {
  // xdg-open can take a path with a line break for a URL.
  if (!isAbsolute(path) || /\p{Cc}/u.test(path)) return "failed";
  try {
    if (!(await stat(path)).isDirectory()) return "missing";
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "failed";
  }
  if (platform !== "darwin" && !env["DISPLAY"] && !env["WAYLAND_DISPLAY"]) return "noDesktop";

  const [command, ...args] = openCommand(platform, path);
  return new Promise((resolve) => {
    // Detached, so the file manager outlives bb's idle worker.
    const child = spawn(command, args, { env, detached: true, stdio: "ignore" });
    child.unref();
    const timer = setTimeout(() => resolve("opened"), SETTLE_MS);
    const settle = (result: OpenFolderResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    child.once("error", () => settle("failed"));
    child.once("exit", (code) => settle(code === 0 ? "opened" : "failed"));
  });
}
