import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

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
const KILL_ESCALATION_MS = 2_000;
const MAX_SUGGESTION_CHARS = 200;
const MAX_STDIO_BYTES = 128 * 1024;
const CLAUDE_EXECUTABLE_ENV = "BB_CLAUDE_CODE_EXECUTABLE";

// Adapted from T3 Code's CODEX_PROMPT_SUGGESTION_PROMPT (CodexAdapterV2.ts).
export const PROMPT_SUGGESTION_SYSTEM_PROMPT =
  "Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it, in under 20 words. Do not use tools. If there is no clear next step, reply with nothing.";

const EMPTY_SUGGESTION_PATTERNS = [
  /^nothing\.?$/i,
  /^none\.?$/i,
  /^n\/a\.?$/i,
  /^no clear next step\.?$/i,
  /^no next step\.?$/i,
  /^delegated task\b/i,
];

export function buildPromptSuggestionInput(context: PromptSuggestionContext): string {
  return `User:\n${context.lastUserMessage}\n\nAssistant:\n${context.lastAssistantReply}`;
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

  const binaryName = process.platform === "win32" ? "claude.exe" : "claude";
  const pathValue = env.PATH ?? "";
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) continue;
    const candidate = join(trimmed, binaryName);
    if (isExecutableFile(candidate)) return candidate;
  }

  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME)?.trim();
  const fallbacks: string[] = [];
  if (home) {
    if (process.platform === "win32") {
      fallbacks.push(join(home, ".local", "bin", binaryName));
    } else {
      fallbacks.push(
        join(home, ".local", "bin", binaryName),
        join(home, ".claude", "local", binaryName),
        join(home, ".local", "share", "mise", "shims", binaryName),
      );
    }
  }
  if (process.platform !== "win32") {
    fallbacks.push("/opt/homebrew/bin/claude", "/usr/local/bin/claude");
  }
  return fallbacks.find(isExecutableFile) ?? null;
}

export function buildClaudeCliArgs(model: string = DEFAULT_CLAUDE_SUGGESTION_MODEL): string[] {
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
    PROMPT_SUGGESTION_SYSTEM_PROMPT,
  ];
}

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
    detached?: boolean;
  },
) => ChildProcess;

export interface ClaudeCliGeneratorOptions {
  readonly log: PromptSuggestionLogger;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveExecutable?: (env: NodeJS.ProcessEnv) => string | null;
  readonly spawnImpl?: SpawnProcess;
}

export function createClaudeCliGenerator(
  options: ClaudeCliGeneratorOptions,
): PromptSuggestionGenerator {
  const model = options.model ?? DEFAULT_CLAUDE_SUGGESTION_MODEL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLAUDE_SUGGESTION_TIMEOUT_MS;
  const resolveBinary = options.resolveExecutable ?? resolveClaudeExecutable;
  const spawnProcess: SpawnProcess =
    options.spawnImpl ?? ((command, args, spawnOptions) => spawn(command, [...args], spawnOptions));

  return {
    async generate(context, { signal }) {
      const startedAt = Date.now();
      const elapsed = () => Date.now() - startedAt;

      if (signal.aborted) {
        return { text: null, latencyMs: elapsed() };
      }

      const env = options.env ?? process.env;
      const executable = resolveBinary(env);
      if (executable === null) {
        options.log.warn("prompt-suggestion: claude CLI not found on PATH");
        return { text: null, latencyMs: elapsed() };
      }

      const args = buildClaudeCliArgs(model);
      const promptInput = buildPromptSuggestionInput(context);

      return await new Promise<PromptSuggestionResult>((resolve) => {
        let settled = false;
        let timedOut = false;
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        let child: ChildProcess;

        const finish = (text: string | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          if (killTimer !== null) clearTimeout(killTimer);
          signal.removeEventListener("abort", onAbort);
          resolve({ text, latencyMs: elapsed() });
        };

        const sendSignal = (sig: NodeJS.Signals) => {
          if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
            try {
              process.kill(-child.pid, sig);
              return;
            } catch {
              // Fall back to direct child kill when the child is not a process group leader.
            }
          }
          try {
            child.kill(sig);
          } catch {
            // Already exited.
          }
        };

        const terminateChild = () => {
          if (child.exitCode !== null || child.killed) return;
          sendSignal("SIGTERM");
          killTimer = setTimeout(() => {
            if (child.exitCode === null) {
              sendSignal("SIGKILL");
            }
          }, KILL_ESCALATION_MS);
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
            cwd: tmpdir(),
            env,
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
          });
        } catch (error) {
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
          if (!signal.aborted && !timedOut) {
            options.log.warn(
              `prompt-suggestion: claude CLI process error (thread=${context.threadId}): ${error.message}`,
            );
          }
          finish(null);
        });

        child.on("close", (code) => {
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
