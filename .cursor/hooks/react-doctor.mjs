import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const HOOK_EVENT_NAME = "stop";
const MAX_CONTINUATIONS = 1;

// --verbose scans on large diffs can exceed spawnSync's 1 MiB default.
const SPAWN_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const readFileOrEmpty = (source) => {
  try {
    return readFileSync(source, "utf8");
  } catch {
    return "";
  }
};

const shouldScan = (input) => {
  if (HOOK_EVENT_NAME === "Stop") return !input.stop_hook_active;
  if (input.status && input.status !== "completed") return false;
  const loopCount = Number(input.loop_count);
  return !Number.isFinite(loopCount) || loopCount < MAX_CONTINUATIONS;
};

const runReactDoctor = (outputPath) => {
  // Each candidate is a single shell command string (not an args array):
  // `shell: true` is required to run the Windows `.cmd` shims, and an args
  // array with `shell: true` trips Node's DEP0190. A missing command exits
  // 127 via a POSIX shell (no ENOENT error) and 9009 via cmd.exe, so fall
  // through on those. Prefer the same pinned CLI as the Git hook.
  const flags = "--verbose --scope changed --include-untracked --blocking warning --no-score";
  const commands = [
    "bun run doctor --",
    "react-doctor",
    "pnpm dlx react-doctor@latest",
    "npx --yes react-doctor@latest",
  ];

  for (const command of commands) {
    const result = spawnSync(`${command} ${flags}`, {
      encoding: "utf8",
      shell: true,
      maxBuffer: SPAWN_MAX_BUFFER_BYTES,
    });
    if (result.error?.code === "ENOENT" || result.status === 127 || result.status === 9009)
      continue;
    try {
      writeFileSync(outputPath, (result.stdout || "") + (result.stderr || ""));
    } catch {}
    return result.status;
  }

  return 0;
};

const cleanup = (...paths) => {
  for (const path of paths) {
    try {
      unlinkSync(path);
    } catch {}
  }
};

const main = () => {
  let input;
  try {
    input = JSON.parse(readFileOrEmpty(0) || "{}");
  } catch {
    input = {};
  }

  if (!shouldScan(input)) {
    process.exit(0);
  }

  const projectRoot = process.env.CLAUDE_PROJECT_DIR || join(__dirname, "../..");
  const outputPath = join(tmpdir(), `react-doctor-agent-hook-output-${process.pid}.txt`);

  try {
    process.chdir(projectRoot);
  } catch {
    process.exit(0);
  }

  const scanResult = runReactDoctor(outputPath);
  if (scanResult === 0) {
    cleanup(outputPath);
    process.exit(0);
  }

  // The write above is best-effort (unwritable tmpdir), so the read is too
  // — a hook must never crash the agent loop with a stack trace.
  const scanOutput = readFileOrEmpty(outputPath).trim();
  cleanup(outputPath);

  if (!scanOutput) {
    process.exit(0);
  }

  const message = `React Doctor found issues in the changed files. Review this output and fix the regressions before finishing. For confirmed issues that cannot be fixed now, create GitHub issues with the rule, file/line, confidence, impact, and proposed fix.\n\n${scanOutput}`;

  if (HOOK_EVENT_NAME === "Stop") {
    console.log(JSON.stringify({ decision: "block", reason: message }));
  } else {
    console.log(JSON.stringify({ followup_message: message }));
  }
};

main();
