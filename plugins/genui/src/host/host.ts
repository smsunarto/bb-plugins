import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { videoContract, type VideoCheck } from "../contract/video-host";

export default experimental_defineHostEntry({
  contract: videoContract,
  handlers: {
    // Match BB's rooted preview reads, including links within the root. No bytes leave the host.
    async checkVideo({ rootPath, file }): Promise<VideoCheck> {
      try {
        if (!path.isAbsolute(rootPath) || !(await lstat(rootPath)).isDirectory()) {
          return { ok: false, error: "Invalid video root." };
        }
        const root = await realpath(rootPath);
        const target = await realpath(path.join(root, file));
        const relative = path.relative(root, target);
        if (
          !relative ||
          relative === ".." ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          return { ok: false, error: "Video resolves outside its workspace or storage." };
        }
        const handle = await open(
          target,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          return (await handle.stat()).isFile()
            ? { ok: true }
            : { ok: false, error: "Video must be a regular file." };
        } finally {
          await handle.close();
        }
      } catch (cause) {
        return {
          ok: false,
          error:
            cause instanceof Error && "code" in cause && cause.code === "ENOENT"
              ? "Video file not found."
              : "Video could not be read.",
        };
      }
    },
  },
});
