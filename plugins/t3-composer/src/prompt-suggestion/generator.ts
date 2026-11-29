import type { ChildProcess } from "node:child_process";
import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { instructionFiles } from "@bb-plugins/instructions";
import {
  experimental_execHostFile,
  experimental_hostToolchain,
  experimental_spawnHostProcess,
} from "@get-bb/plugin-sdk/process";

export interface PromptSuggestionContext {
  readonly threadId: string;
  readonly turnKey: string;
  readonly lastUserMessage: string;
  readonly lastAssistantReply: string;
}

export interface PromptSuggestionResult {
  readonly text: string | null;
  /** Resolves once any spawned child process has actually closed. */
  readonly closed?: Promise<void>;
}

/**
 * Pluggable suggestion source. Today backed by a stateless `claude -p --model haiku` run;
 * a native provider source (Claude `promptSuggestions` or Codex `thread/sample`) can replace
 * this without touching the composer UI or RPC contract.
 */
export interface PromptSuggestionGenerator {
  generate(
    context: PromptSuggestionContext,
    options: { readonly signal: AbortSignal },
  ): Promise<PromptSuggestionResult>;
}

export interface PromptSuggestionLogger {
  warn(message: string): void;
}

export const DEFAULT_CLAUDE_SUGGESTION_MODEL = "haiku";
export const DEFAULT_CLAUDE_SUGGESTION_TIMEOUT_MS = 20_000;
export const DEFAULT_KILL_ESCALATION_MS = 2_000;
const MAX_SUGGESTION_CHARS = 200;
const MAX_ERROR_LOG_CHARS = 300;
const MAX_STDIO_BYTES = 128 * 1024;
const MISE_WHICH_TIMEOUT_MS = 3_000;
const CLAUDE_EXECUTABLE_ENV = "BB_CLAUDE_CODE_EXECUTABLE";
const PROMPT_SUGGESTION_INSTRUCTION_NAME = "prompt-suggestion";

const instructions = instructionFiles(import.meta.url);

const EMPTY_SUGGESTION_PATTERNS = [
  /^nothing\.?$/i,
  /^none\.?$/i,
  /^n\/a\.?$/i,
  /^no clear next step\.?$/i,
  /^no next step\.?$/i,
  /^delegated task\b/i,
];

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

const DELIMITER_TAG_PATTERN = /<\/?(?:conversation_tail|user_message|assistant_reply)\b[^>]*>/gi;

// Zero-width/invisible format code points stripped from suggestions (preserving ZWJ U+200D and
// variation selectors such as VS16 U+FE0F so joined emoji stay intact).
const DISALLOWED_FORMAT_CODE_POINTS = new Set([
  0x00ad, 0x061c, 0x200b, 0x200c, 0x200e, 0x200f, 0xfeff,
]);
const DISALLOWED_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x08],
  [0x0b, 0x0c],
  [0x0e, 0x1f],
  [0x7f, 0x9f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0xe0000, 0xe007f],
];

function isDisallowedCodePoint(cp: number): boolean {
  if (DISALLOWED_FORMAT_CODE_POINTS.has(cp)) return true;
  return DISALLOWED_CODE_POINT_RANGES.some(([min, max]) => cp >= min && cp <= max);
}

function stripInvisibleAndControls(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && !isDisallowedCodePoint(cp)) {
      out += ch;
    }
  }
  return out;
}

export function readPromptSuggestionSystemPrompt(): string {
  return instructions.read(PROMPT_SUGGESTION_INSTRUCTION_NAME);
}

function escapeTranscriptDelimiters(text: string): string {
  return text.replace(DELIMITER_TAG_PATTERN, (match) =>
    match.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  );
}

export function buildPromptSuggestionInput(context: PromptSuggestionContext): string {
  const userMessage = escapeTranscriptDelimiters(context.lastUserMessage);
  const assistantReply = escapeTranscriptDelimiters(context.lastAssistantReply);
  return [
    "<conversation_tail>",
    "<user_message>",
    userMessage,
    "</user_message>",
    "<assistant_reply>",
    assistantReply,
    "</assistant_reply>",
    "</conversation_tail>",
  ].join("\n");
}

export function buildClaudeChildEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_CHILD_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) filtered[key] = value;
  }
  return filtered;
}

export function normalizeSuggestedPrompt(raw: string): string | null {
  let text = stripInvisibleAndControls(raw).replace(/\s+/g, " ").trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (text.length === 0 || text.length > MAX_SUGGESTION_CHARS) return null;
  if (EMPTY_SUGGESTION_PATTERNS.some((pattern) => pattern.test(text))) return null;
  return text;
}

export function parseClaudeJsonOutput(
  stdout: string,
):
  | { readonly ok: true; readonly text: string | null }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty stdout" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "invalid JSON output" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, reason: "unexpected JSON payload" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.is_error === true) {
    const rawDetail =
      typeof record.result === "string" ? record.result.trim() : "claude returned is_error";
    return { ok: false, reason: rawDetail.slice(0, MAX_ERROR_LOG_CHARS) };
  }
  if (typeof record.result !== "string") {
    return { ok: true, text: null };
  }
  return { ok: true, text: normalizeSuggestedPrompt(record.result) };
}

function isExecutableFile(candidatePath: string): boolean {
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

export function buildClaudeCliArgs(
  model: string = DEFAULT_CLAUDE_SUGGESTION_MODEL,
  systemPrompt: string = readPromptSuggestionSystemPrompt(),
): string[] {
  return [
    "-p",
    "--model",
    model,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--tools",
    "",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--effort",
    "low",
    "--system-prompt",
    systemPrompt,
  ];
}

export interface ClaudeCliGeneratorOptions {
  readonly log: PromptSuggestionLogger;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly killEscalationMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveExecutable?: (env: NodeJS.ProcessEnv) => Promise<string | null> | string | null;
}

export function createClaudeCliGenerator(
  options: ClaudeCliGeneratorOptions,
): PromptSuggestionGenerator {
  const model = options.model ?? DEFAULT_CLAUDE_SUGGESTION_MODEL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLAUDE_SUGGESTION_TIMEOUT_MS;
  const killEscalationMs = options.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
  const resolveBinary = options.resolveExecutable ?? resolveClaudeExecutable;
  let cachedExecutable: string | null = null;

  const getExecutable = async (sourceEnv: NodeJS.ProcessEnv): Promise<string | null> => {
    if (cachedExecutable !== null && isExecutableFile(cachedExecutable)) {
      return cachedExecutable;
    }
    const resolved = await resolveBinary(sourceEnv);
    cachedExecutable = resolved;
    return resolved;
  };

  return {
    async generate(context, { signal }) {
      if (signal.aborted) {
        return { text: null };
      }

      const sourceEnv = options.env ?? process.env;
      const executable = await getExecutable(sourceEnv);
      if (signal.aborted) {
        return { text: null };
      }
      if (executable === null) {
        options.log.warn("prompt-suggestion: claude CLI not found on PATH");
        return { text: null };
      }

      let systemPrompt: string;
      try {
        systemPrompt = readPromptSuggestionSystemPrompt();
      } catch (error) {
        options.log.warn(
          `prompt-suggestion: failed to read system prompt instruction: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { text: null };
      }

      let scratchDir: string;
      try {
        scratchDir = mkdtempSync(join(tmpdir(), "bb-t3-suggest-"));
      } catch (error) {
        options.log.warn(
          `prompt-suggestion: failed to create temporary directory: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { text: null };
      }

      const cleanupScratchDir = () => {
        try {
          rmSync(scratchDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of temp working directory.
        }
      };

      const args = buildClaudeCliArgs(model, systemPrompt);
      const promptInput = buildPromptSuggestionInput(context);
      const childEnv = buildClaudeChildEnv(sourceEnv);

      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      let closedSignaled = false;
      const markClosed = () => {
        if (closedSignaled) return;
        closedSignaled = true;
        resolveClosed();
      };

      return await new Promise<PromptSuggestionResult>((resolve) => {
        let settled = false;
        let timedOut = false;
        let childClosed = false;
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        let child: ChildProcess;

        const clearKillTimer = () => {
          if (killTimer !== null) {
            clearTimeout(killTimer);
            killTimer = null;
          }
        };

        // Leaves `killTimer` running until `child` actually closes so a child trapping SIGTERM
        // still receives SIGKILL after `finish(null)` resolves. Callers wait on `closed` before
        // releasing the single-process concurrency slot.
        const finish = (text: string | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          signal.removeEventListener("abort", onAbort);
          resolve({ text, closed });
        };

        const terminateChild = () => {
          if (childClosed || child.exitCode !== null || killTimer !== null) return;
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
          killTimer = setTimeout(() => {
            killTimer = null;
            if (!childClosed && child.exitCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                // Already exited.
              }
            }
          }, killEscalationMs);
          killTimer.unref?.();
        };

        const onAbort = () => {
          terminateChild();
          finish(null);
        };

        const timeoutTimer = setTimeout(() => {
          timedOut = true;
          terminateChild();
          options.log.warn(
            `prompt-suggestion: claude CLI timed out after ${timeoutMs}ms (thread=${context.threadId})`,
          );
          finish(null);
        }, timeoutMs);
        timeoutTimer.unref?.();

        try {
          child = experimental_spawnHostProcess(executable, args, {
            cwd: scratchDir,
            env: childEnv,
            stdio: ["pipe", "pipe", "pipe"],
          });
        } catch (error) {
          childClosed = true;
          cachedExecutable = null;
          clearKillTimer();
          cleanupScratchDir();
          markClosed();
          options.log.warn(
            `prompt-suggestion: failed to spawn claude CLI (thread=${context.threadId}): ${error instanceof Error ? error.message : String(error)}`,
          );
          finish(null);
          return;
        }

        signal.addEventListener("abort", onAbort, { once: true });

        let stdout = "";
        let stderr = "";
        let stdoutBytes = 0;
        let stderrBytes = 0;

        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          if (stdoutBytes >= MAX_STDIO_BYTES) return;
          stdout += chunk;
          stdoutBytes += Buffer.byteLength(chunk, "utf8");
        });

        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          if (stderrBytes >= MAX_STDIO_BYTES) return;
          stderr += chunk;
          stderrBytes += Buffer.byteLength(chunk, "utf8");
        });

        child.on("error", (error) => {
          childClosed = true;
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            cachedExecutable = null;
          }
          clearKillTimer();
          cleanupScratchDir();
          markClosed();
          if (!signal.aborted && !timedOut) {
            options.log.warn(
              `prompt-suggestion: claude CLI process error (thread=${context.threadId}): ${error.message}`,
            );
          }
          finish(null);
        });

        child.on("close", (code) => {
          childClosed = true;
          clearKillTimer();
          cleanupScratchDir();
          markClosed();
          if (signal.aborted || timedOut) {
            finish(null);
            return;
          }
          if (code !== 0) {
            const detail = stderr.trim().slice(0, MAX_ERROR_LOG_CHARS);
            options.log.warn(
              `prompt-suggestion: claude CLI exited with code ${code ?? "null"} (thread=${context.threadId})${detail ? `: ${detail}` : ""}`,
            );
            finish(null);
            return;
          }
          const parsed = parseClaudeJsonOutput(stdout);
          if (!parsed.ok) {
            options.log.warn(
              `prompt-suggestion: failed to parse claude CLI output (thread=${context.threadId}): ${parsed.reason}`,
            );
            finish(null);
            return;
          }
          finish(parsed.text);
        });

        // Ignore EPIPE if the child exits before reading stdin.
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(promptInput);
      });
    },
  };
}
