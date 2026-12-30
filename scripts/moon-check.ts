/**
 * Moon shares completed checks between linked worktrees, but each checkout
 * schedules cache misses independently. Join only runs of the same task hash.
 */
import { dlopen } from "bun:ffi";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const command = [process.execPath, ...process.argv.slice(2)];

async function run() {
  const child = Bun.spawn(command, { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  let cancelled = false;
  const forward = (signal: "SIGINT" | "SIGTERM") => {
    cancelled = true;
    child.kill(signal);
  };
  const interrupt = () => forward("SIGINT");
  const terminate = () => forward("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).bytes(),
      new Response(child.stderr).bytes(),
    ]);
    return { code, stdout, stderr, interrupted: cancelled || child.signalCode !== null };
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

async function check(fd: number, path: string) {
  const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  });
  try {
    const LOCK_EX = 2;
    const LOCK_NB = 4;
    if (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
      process.stderr.write(
        `Waiting for the same ${process.env.MOON_TARGET} check in another worktree\n`,
      );
      if (libc.symbols.flock(fd, LOCK_EX) !== 0) throw new Error(`Cannot lock ${path}`);
    }
  } finally {
    libc.close();
  }

  // Unlink publishes a completed result only to callers that already opened
  // this inode. After a crash the kernel drops the lock but the name remains,
  // so the next owner reruns the check instead of trusting a partial result.
  if (fstatSync(fd).nlink === 0) {
    const data = readFileSync(fd);
    const code = data.readUInt8(0);
    const split = 5 + data.readUInt32LE(1);
    return { code, stdout: data.subarray(5, split), stderr: data.subarray(split) };
  }
  ftruncateSync(fd, 0);
  const result = await run();
  if (!result.interrupted) {
    const header = Buffer.alloc(5);
    header.writeUInt8(result.code);
    header.writeUInt32LE(result.stdout.length, 1);
    for (const part of [header, result.stdout, result.stderr]) writeFileSync(fd, part);
    unlinkSync(path);
  }
  return result;
}

async function main() {
  const { MOON_TASK_HASH: hash, MOON_CACHE: cache } = process.env;
  // --force sets write-only mode. Never borrow a result on a forced run.
  if (!hash || !/^[a-f0-9]{64}$/.test(hash) || (cache !== "read-write" && cache !== "read")) {
    if (process.execve) process.execve(process.execPath, command, process.env);
    return run();
  }
  const gitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).trimEnd();
  const dir = join(gitDir, "moon-checks");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, hash);
  const fd = openSync(path, "a+", 0o600);
  try {
    return await check(fd, path);
  } finally {
    closeSync(fd);
  }
}

const { code, stdout, stderr } = await main();
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
