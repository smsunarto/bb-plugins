import type { ChildProcess } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instructionFiles } from "@bb-plugins/instructions";
import {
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
  readonly latencyMs: number;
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
const MAX_STDIO_BYTES = 128 * 1024;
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
  let text = raw.replace(/\s+/g, " ").trim();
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
    const detail = typeof record.result === "string" ? record.result : "claude returned is_error";
    return { ok: false, reason: detail };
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

export function resolveClaudeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env[CLAUDE_EXECUTABLE_ENV]?.trim();
  if (explicit && isExecutableFile(explicit)) {
    return explicit;
  }

  const resolved = experimental_hostToolchain.resolve("claude", {
    env: buildClaudeChildEnv(env),
  });
  if (resolved !== null) return resolved;

  const home = env.HOME?.trim();
  if (home) {
    const localClaude = join(home, ".claude", "local", "claude");
    if (isExecutableFile(localClaude)) return localClaude;
  }

  return null;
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

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
  },
) => ChildProcess;

export interface ClaudeCliGeneratorOptions {
  readonly log: PromptSuggestionLogger;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly killEscalationMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveExecutable?: (env: NodeJS.ProcessEnv) => string | null;
  readonly spawnImpl?: SpawnProcess;
}

export function createClaudeCliGenerator(
  options: ClaudeCliGeneratorOptions,
): PromptSuggestionGenerator {
  const model = options.model ?? DEFAULT_CLAUDE_SUGGESTION_MODEL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLAUDE_SUGGESTION_TIMEOUT_MS;
  const killEscalationMs = options.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
  const resolveBinary = options.resolveExecutable ?? resolveClaudeExecutable;
  const spawnProcess: SpawnProcess =
    options.spawnImpl ??
    ((command, args, spawnOptions) =>
      experimental_spawnHostProcess(command, args, {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        stdio: spawnOptions.stdio,
      }));

  return {
    async generate(context, { signal }) {
      const startedAt = Date.now();
      const elapsed = () => Date.now() - startedAt;

      if (signal.aborted) {
        return { text: null, latencyMs: elapsed() };
      }

      const sourceEnv = options.env ?? process.env;
      const executable = resolveBinary(sourceEnv);
      if (executable === null) {
        options.log.warn("prompt-suggestion: claude CLI not found on PATH");
        return { text: null, latencyMs: elapsed() };
      }

      let systemPrompt: string;
      try {
        systemPrompt = readPromptSuggestionSystemPrompt();
      } catch (error) {
        options.log.warn(
          `prompt-suggestion: failed to read system prompt instruction: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { text: null, latencyMs: elapsed() };
      }

      let scratchDir: string;
      try {
        scratchDir = mkdtempSync(join(tmpdir(), "bb-t3-suggest-"));
      } catch (error) {
        options.log.warn(
          `prompt-suggestion: failed to create temporary directory: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { text: null, latencyMs: elapsed() };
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

        // Intentionally leaves `killTimer` running until `child` actually closes so a child
        // trapping SIGTERM still receives SIGKILL after `finish(null)` resolves the caller.
        const finish = (text: string | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          signal.removeEventListener("abort", onAbort);
          resolve({ text, latencyMs: elapsed() });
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
          child = spawnProcess(executable, args, {
            cwd: scratchDir,
            env: childEnv,
            stdio: ["pipe", "pipe", "pipe"],
          });
        } catch (error) {
          childClosed = true;
          clearKillTimer();
          cleanupScratchDir();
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
          clearKillTimer();
          cleanupScratchDir();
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
          if (signal.aborted || timedOut) {
            finish(null);
            return;
          }
          if (code !== 0) {
            const detail = stderr.trim().slice(0, 300);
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
