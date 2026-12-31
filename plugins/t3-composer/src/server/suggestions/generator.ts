import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_spawnHostProcess } from "@get-bb/plugin-sdk/process";
import { Deferred, Effect, Option, Predicate, Schema } from "effect";
import {
  buildClaudeChildEnv,
  isExecutableFile,
  resolveClaudeExecutable,
} from "./claude-executable";
import {
  buildClaudeCliArgs,
  buildPromptSuggestionInput,
  MAX_ERROR_LOG_CHARS,
  parseClaudeJsonOutput,
} from "./claude-prompt";
import type { PromptSuggestionTranscript } from "./transcript";

export const DEFAULT_CLAUDE_SUGGESTION_TIMEOUT_MS = 20_000;
export const DEFAULT_KILL_ESCALATION_MS = 2_000;
const MAX_STDIO_BYTES = 128 * 1024;

/**
 * Pluggable suggestion source. Today backed by a stateless `claude -p --model haiku` run;
 * a native provider source (Claude `promptSuggestions` or Codex `thread/sample`) can replace
 * this without touching the composer UI or RPC contract.
 */
export interface PromptSuggestionGenerator {
  /**
   * The next message to suggest, or null for none. Interrupting it ends the work it started, and
   * the interruption completes only once that work is gone.
   */
  readonly generate: (
    transcript: PromptSuggestionTranscript,
  ) => Effect.Effect<string | null, SuggestionFailed>;
}

/** The source gave no answer. */
export class SuggestionFailed extends Schema.TaggedError<SuggestionFailed>()("SuggestionFailed", {
  message: Schema.String,
  /** The program behind the source is gone, so the next run has to look for it again. */
  missing: Schema.optional(Schema.Boolean),
}) {}

export interface ClaudeCliGeneratorOptions {
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly killEscalationMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveExecutable?: (env: NodeJS.ProcessEnv) => Promise<string | null> | string | null;
}

const text = (error: unknown) => (Predicate.isError(error) ? error.message : String(error));

/** Reads a child's output stream up to the size cap. */
function collect(stream: ChildProcess["stdout"]): () => string {
  let read = "";
  let bytes = 0;
  stream?.setEncoding("utf8");
  stream?.on("data", (chunk: string) => {
    if (bytes >= MAX_STDIO_BYTES) return;
    read += chunk;
    bytes += Buffer.byteLength(chunk, "utf8");
  });
  return () => read;
}

export function createClaudeCliGenerator(
  options: ClaudeCliGeneratorOptions = {},
): PromptSuggestionGenerator {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLAUDE_SUGGESTION_TIMEOUT_MS;
  const killEscalationMs = options.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
  const sourceEnv = options.env ?? process.env;
  const resolve = options.resolveExecutable ?? resolveClaudeExecutable;
  let cached: string | null = null;

  const findExecutable = Effect.gen(function* () {
    if (cached === null || !isExecutableFile(cached))
      cached = yield* Effect.tryPromise({
        try: async () => resolve(sourceEnv),
        catch: (error) =>
          new SuggestionFailed({ message: `failed to find claude: ${text(error)}` }),
      });
    if (cached === null)
      return yield* new SuggestionFailed({ message: "claude CLI not found on PATH" });
    return cached;
  });

  const scratchDir = Effect.acquireRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "bb-t3-suggest-")),
      catch: (error) =>
        new SuggestionFailed({ message: `failed to create temporary directory: ${text(error)}` }),
    }),
    // Best-effort cleanup of the temp working directory.
    (dir) => Effect.ignore(Effect.tryPromise(() => rm(dir, { recursive: true, force: true }))),
  );

  /** A running child. Closing its scope ends the child, and waits until it is gone. */
  const spawn = (executable: string, args: string[], cwd: string) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const child = experimental_spawnHostProcess(executable, args, {
            cwd,
            env: buildClaudeChildEnv(sourceEnv),
            stdio: ["pipe", "pipe", "pipe"],
          });
          const closed = Deferred.makeUnsafe<number | null, SuggestionFailed>();
          child.on("error", (error: NodeJS.ErrnoException) =>
            Deferred.doneUnsafe(
              closed,
              new SuggestionFailed({
                message: `claude CLI process error: ${error.message}`,
                missing: error.code === "ENOENT",
              }),
            ),
          );
          child.on("close", (code) => Deferred.doneUnsafe(closed, Effect.succeed(code)));
          return { child, closed };
        },
        catch: (error) =>
          new SuggestionFailed({
            message: `failed to spawn claude CLI: ${text(error)}`,
            missing: true,
          }),
      }),
      ({ child, closed }) => {
        const gone = Effect.exit(Deferred.await(closed));
        const kill = (signal: NodeJS.Signals) =>
          Effect.ignore(Effect.try(() => child.kill(signal)));
        return Effect.gen(function* () {
          if (Deferred.isDoneUnsafe(closed)) return;
          yield* kill("SIGTERM");
          // A child may trap SIGTERM. The next run waits for this one, so it cannot be left behind.
          if (Option.isSome(yield* Effect.timeoutOption(gone, killEscalationMs))) return;
          yield* kill("SIGKILL");
          // Its own children may hold these open, and `close` would wait for them.
          child.stdout?.destroy();
          child.stderr?.destroy();
          yield* gone;
        });
      },
    );

  const ask = Effect.fnUntraced(function* (transcript: PromptSuggestionTranscript) {
    const executable = yield* findExecutable;
    const args = yield* Effect.try({
      try: () => buildClaudeCliArgs(options.model),
      catch: (error) =>
        new SuggestionFailed({
          message: `failed to read system prompt instruction: ${text(error)}`,
        }),
    });
    const { child, closed } = yield* spawn(executable, args, yield* scratchDir);
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    // Ignore EPIPE if the child exits before reading stdin.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(buildPromptSuggestionInput(transcript));

    const code = yield* Deferred.await(closed).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new SuggestionFailed({ message: `claude CLI timed out after ${timeoutMs}ms` }),
          ),
      }),
    );
    if (code !== 0) {
      const detail = stderr().trim().slice(0, MAX_ERROR_LOG_CHARS);
      return yield* new SuggestionFailed({
        message: `claude CLI exited with code ${code ?? "null"}${detail ? `: ${detail}` : ""}`,
      });
    }
    const parsed = parseClaudeJsonOutput(stdout());
    if (!parsed.ok)
      return yield* new SuggestionFailed({
        message: `failed to parse claude CLI output: ${parsed.reason}`,
      });
    return parsed.text;
  }, Effect.scoped);

  return {
    generate: (transcript) =>
      ask(transcript).pipe(
        Effect.tapError(({ missing }) =>
          Effect.sync(() => {
            if (missing) cached = null;
          }),
        ),
      ),
  };
}
