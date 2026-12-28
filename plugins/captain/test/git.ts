import { execFileSync } from "node:child_process";

/** Run git in `dir` with a test identity, and return what it prints. */
export const testGit =
  (dir: string) =>
  (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 },
    ).trim();
