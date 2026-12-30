import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "moon-check.ts");
const hash = "a".repeat(64);
const probe = `
  import { appendFileSync, existsSync } from "node:fs";
  const { PROBE, WAIT, STATUS } = process.env;
  process.on("SIGTERM", () => process.exit(143));
  process.on("SIGINT", () => process.exit(130));
  appendFileSync(PROBE, "started\\n");
  const deadline = Date.now() + 15000;
  while (WAIT && !existsSync(PROBE + ".go") && Date.now() < deadline) await Bun.sleep(20);
  console.log("stdout " + process.pid);
  console.error("stderr " + process.pid);
  process.exitCode = Number(STATUS);
`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "moon-check-"));
  const other = join(dir, "other");
  const file = join(dir, "runs");
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env: cleanEnv });
  git("init", "-q");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-qm",
    "base",
    "--allow-empty",
    "--no-gpg-sign",
  );
  git("worktree", "add", "-q", "--detach", other);
  function start(cwd: string, env: NodeJS.ProcessEnv = {}) {
    const child = Bun.spawn([process.execPath, script, "-e", probe], {
      cwd,
      env: {
        ...cleanEnv,
        PROBE: file,
        STATUS: "0",
        MOON_TARGET: "root:test",
        MOON_TASK_HASH: hash,
        MOON_CACHE: "read-write",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new Response(child.stdout).text();
    const [errors, messages] = child.stderr.tee();
    const stderr = new Response(errors).text();
    const result = Promise.all([child.exited, stdout, stderr]);
    return {
      child,
      result,
      firstMessage: async () => {
        const chunk = await messages.getReader().read();
        return new TextDecoder().decode(chunk.value);
      },
    };
  }
  return {
    start: (env?: NodeJS.ProcessEnv) => start(other, env),
    leader: async (status: number) => {
      const run = start(dir, { WAIT: "1", STATUS: String(status) });
      while (!existsSync(file) && run.child.exitCode === null) await Bun.sleep(10);
      expect(existsSync(file)).toBe(true);
      return run;
    },
    release: () => writeFileSync(file + ".go", ""),
    calls: () => readFileSync(file, "utf8").trim().split("\n").length,
  };
}

test.each([0, 7])(
  "overlapping worktrees share output and exit %i, then retry fresh",
  async (code) => {
    const f = fixture();
    const first = await f.leader(code);
    const second = f.start();
    // Hold the first check until the other checkout has joined it.
    try {
      expect(await second.firstMessage()).toContain("Waiting for the same root:test");
    } finally {
      f.release();
    }
    const [status, stdout, stderr] = await first.result;
    expect(status).toBe(code);
    expect(stdout).toContain("stdout ");
    expect(stderr).toContain("stderr ");
    const [otherStatus, otherOut, otherErr] = await second.result;
    expect(otherStatus).toBe(code);
    expect(otherOut).toBe(stdout);
    expect(otherErr).toEndWith(stderr);
    expect(f.calls()).toBe(1);
    expect((await f.start().result)[0]).toBe(0);
    expect(f.calls()).toBe(2);
  },
  30000,
);

test("different task hashes, forced, uncached and non-Moon invocations run independently", async () => {
  const f = fixture();
  const first = await f.leader(7);
  try {
    for (const env of [
      { MOON_TASK_HASH: "b".repeat(64) },
      { MOON_CACHE: "write" },
      { MOON_CACHE: "off" },
      { MOON_TASK_HASH: "" },
    ]) {
      expect((await f.start(env).result)[0]).toBe(0);
    }
    expect(f.calls()).toBe(5);
  } finally {
    f.release();
    await first.result;
  }
}, 30000);

test.each(["SIGTERM", "SIGINT"] as const)(
  "a waiter takes over when the original check catches %s and exits normally",
  async (signal) => {
    const f = fixture();
    const first = await f.leader(7);
    const second = f.start();
    try {
      expect(await second.firstMessage()).toContain("Waiting for the same root:test");
      first.child.kill(signal);
      expect((await first.result)[0]).toBe(signal === "SIGTERM" ? 143 : 130);
      expect((await second.result)[0]).toBe(0);
      expect(f.calls()).toBe(2);
    } finally {
      f.release();
    }
  },
  30000,
);

test("a killed owner leaves no stale result or lock", async () => {
  const f = fixture();
  const first = await f.leader(7);
  first.child.kill("SIGKILL");
  await first.result;
  f.release();
  expect((await f.start().result)[0]).toBe(0);
  expect(f.calls()).toBe(2);
}, 30000);
