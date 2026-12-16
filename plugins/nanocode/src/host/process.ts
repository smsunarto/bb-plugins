import type { ChildProcess } from "node:child_process";
import {
  experimental_killPortableProcess as kill,
  experimental_readBoundedLines as readLines,
  experimental_recordProviderChildIo as record,
  experimental_spawnPortableProcess as spawn,
} from "@get-bb/plugin-sdk/provider-bridge";

interface Run {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  threadId: string;
  prompt: string;
  signal: AbortSignal;
  stream: {
    line: (line: string) => void;
    diagnostic: (line: string) => void;
    overflow: () => void;
  };
}

// A stop owns just this run, including its pending shell commands. Prefer
// Nanocode's signal handler so it can shut down its session store cleanly.
function terminate(child: ChildProcess, signal: NodeJS.Signals) {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The child may have exited between the signal and the close event.
    }
  }
  kill(child, signal);
}

export function execute(run: Run): Promise<number | null> {
  run.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn({
      command: run.command,
      args: run.args,
      cwd: run.cwd,
      env: run.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    record(child, { threadId: run.threadId });
    let closed = false;
    let fault: Error | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;

    function settle(code: number | null) {
      if (closed) return;
      closed = true;
      run.signal.removeEventListener("abort", stop);
      clearTimeout(escalation);
      clearTimeout(deadline);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (fault) reject(fault);
      else resolve(code);
    }
    function stop() {
      if (closed || escalation) return;
      terminate(child, "SIGTERM");
      escalation = setTimeout(() => terminate(child, "SIGKILL"), 1200);
      deadline ??= setTimeout(() => settle(null), 2200);
    }
    const current = () => !closed && !run.signal.aborted;
    child.once("error", (error) => {
      fault = error;
      settle(null);
    });
    child.once("exit", (code) => {
      // A descendant can inherit stdout. Drain late records but never let
      // that descendant hold the turn open indefinitely.
      deadline ??= setTimeout(() => settle(code), 1000);
    });
    child.once("close", settle);
    run.signal.addEventListener("abort", stop, { once: true });
    if (!child.stdin || !child.stdout || !child.stderr) {
      fault = new Error("Could not open Nanocode's standard streams.");
      stop();
      return;
    }
    readLines({
      input: child.stdout,
      maxLineBytes: 16 * 1024 * 1024,
      onLine: (line) => {
        if (current()) run.stream.line(line);
      },
      onOverflow: () => {
        if (current()) run.stream.overflow();
      },
    });
    readLines({
      input: child.stderr,
      maxLineBytes: 64 * 1024,
      onLine: (line) => {
        if (current()) run.stream.diagnostic(line);
      },
      onOverflow: () => {},
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      // CLI validation can close stdin early. Keep the more useful diagnostic.
      if (error.code !== "EPIPE") {
        fault = error;
        stop();
      }
    });
    child.stdin.end(run.prompt);
  });
}
