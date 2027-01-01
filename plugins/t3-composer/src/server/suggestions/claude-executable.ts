/** Finds the `claude` binary to run, and the environment it runs in. */
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { experimental_execHostFile, experimental_hostToolchain } from "@get-bb/plugin-sdk/process";

const MISE_WHICH_TIMEOUT_MS = 3_000;
const CLAUDE_EXECUTABLE_ENV = "BB_CLAUDE_CODE_EXECUTABLE";

/**
 * Explicit environment allowlist for the child `claude -p` process. Keeps user/login, locale,
 * temp, proxy, and Claude config location while dropping session/API/BB overrides such as
 * `CLAUDECODE`, `CLAUDE_CODE_*`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, and `BB_*`.
 */
const ALLOWED_CHILD_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "TERM",
  "COLORTERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CLAUDE_CONFIG_DIR",
] as const;

export function buildClaudeChildEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) filtered[key] = value;
  }
  return filtered;
}

export function isExecutableFile(candidatePath: string): boolean {
  try {
    accessSync(candidatePath, constants.X_OK);
    return statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function isMiseShim(candidatePath: string, realPath: string): boolean {
  return (
    basename(realPath) === "mise" ||
    candidatePath.includes("/mise/shims/") ||
    candidatePath.includes("\\mise\\shims\\")
  );
}

/**
 * Unwraps a mise shim (which adds ~1.1 s per spawn and sits between SIGKILL and the real binary)
 * to the underlying `claude` executable. Checks the zero-spawn `installs/claude/latest/claude`
 * path next to `shims/` first, then falls back to a single `mise which claude` lookup.
 */
async function unwrapMiseShim(candidatePath: string, env: NodeJS.ProcessEnv): Promise<string> {
  const miseDataDir = dirname(dirname(candidatePath));
  const latestInstall = join(miseDataDir, "installs", "claude", "latest", "claude");
  if (isExecutableFile(latestInstall)) {
    return latestInstall;
  }

  try {
    const { stdout } = await experimental_execHostFile("mise", ["which", "claude"], {
      env,
      encoding: "utf8",
      timeout: MISE_WHICH_TIMEOUT_MS,
    });
    const firstLine = stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (firstLine && isExecutableFile(firstLine)) {
      return firstLine;
    }
  } catch {
    // Fall back to the shim if mise lookup fails.
  }

  return candidatePath;
}

export async function resolveClaudeExecutable(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const explicit = env[CLAUDE_EXECUTABLE_ENV]?.trim();
  if (explicit && isExecutableFile(explicit)) {
    return explicit;
  }

  const childEnv = buildClaudeChildEnv(env);
  let candidate = experimental_hostToolchain.resolve("claude", { env: childEnv });

  if (candidate === null) {
    const home = env.HOME?.trim();
    if (home) {
      const localClaude = join(home, ".claude", "local", "claude");
      if (isExecutableFile(localClaude)) candidate = localClaude;
    }
  }

  if (candidate === null) return null;

  // Unwrap only mise shims; keep other candidates (symlinks, Volta shims, macOS /var paths) as-is.
  const real = safeRealpath(candidate);
  if (isMiseShim(candidate, real)) {
    return await unwrapMiseShim(candidate, childEnv);
  }
  return candidate;
}
