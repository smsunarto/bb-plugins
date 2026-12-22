import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { Channel } from "./transport.ts";
import type { Header } from "./results.ts";

// Called after a complete provider result, never in response to a tool call.
// Undefined ends the session. Each callback consumes at most one pending input.
export type Advance = () => string | undefined | Promise<string | undefined>;
export type Invocation = {
  io: Channel;
  cwd: string;
  model: string;
  effort: Header["effort"];
  message: string;
  advance?: Advance;
};
export type Send = (value: object) => void;
export type Events = AsyncIterableIterator<string>;
export const deadlineMs = 360_000;
type Binary = "claude" | "codex" | "agy";
export function binary(model: string): Binary {
  if (model === "gemini-4-neon") return "agy";
  if (model === "gpt-6.3-astra") return "codex";
  if (model.startsWith("claude-")) return "claude";
  throw new Error("Unsupported provider");
}

// CLI diagnostics and protocol payloads can contain local paths or account
// metadata. Keep the channel private and report only the validated fields.
async function* bounded(lines: AsyncIterable<string>) {
  let size = 0;
  for await (const line of lines) {
    size += Buffer.byteLength(line);
    if (size > 16 * 1024 * 1024) throw new Error("Oversized provider stream");
    yield line;
  }
}

export async function drive<T extends { exhausted: boolean }>(
  program: Binary,
  args: string[],
  cwd: string,
  interact: (lines: Events, write: Send) => Promise<T>,
  extra: NodeJS.ProcessEnv = {},
) {
  const { HOME, USER, LANG, PATH } = process.env;
  const child = spawn(program, args, {
    cwd,
    timeout: deadlineMs,
    killSignal: "SIGKILL",
    stdio: ["pipe", "pipe", "ignore"],
    env: { HOME, USER, PATH, LANG, ...extra },
  });
  const exited = once(child, "close").catch(() => [null, "spawn failed"]);
  child.stdin.on("error", () => {
    /* the result or exit code reports a closed pipe */
  });
  const lines = createInterface({ input: child.stdout });
  const send: Send = (value) => child.stdin.write(JSON.stringify(value) + "\n");
  try {
    const response = await interact(bounded(lines), send);
    child.stdin.end();
    if (program === "codex" || response.exhausted) child.kill("SIGTERM");
    const [code, signal] = await exited;
    if ((signal || code !== 0) && !(child.killed && signal === "SIGTERM") && !response.exhausted)
      throw new Error(program + " exited abnormally");
    return response;
  } catch (error) {
    if (child.signalCode === "SIGKILL") throw new Error(program + " timed out", { cause: error });
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      // oxlint-disable-next-line preserve-caught-error -- keep raw protocol data out of test logs
      throw new Error("Invalid " + program + " stream");
    throw error;
  } finally {
    lines.close();
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    await exited;
  }
}

export function emptyUsage() {
  return {
    input: 0,
    output: 0,
    turns: 0,
    costUsd: null,
    cliReprompts: 0,
    cliReply: "",
    excludedCliCalls: 0,
  };
}
