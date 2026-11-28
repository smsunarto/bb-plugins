import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildClaudeCliArgs,
  createClaudeCliGenerator,
  normalizeSuggestedPrompt,
  parseClaudeJsonOutput,
  resolveClaudeExecutable,
} from "./generator";

const tempDirs: string[] = [];

function makeFakeClaude(scriptBody: string): { dir: string; bin: string } {
  const dir = mkdtempSync(join(tmpdir(), "t3-composer-fake-claude-"));
  tempDirs.push(dir);
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\n${scriptBody}\n`, "utf8");
  chmodSync(bin, 0o755);
  return { dir, bin };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildClaudeCliArgs", () => {
  it("builds stateless JSON print args and never passes --resume or --session-id", () => {
    const args = buildClaudeCliArgs("haiku");
    expect(args).toContain("-p");
    expect(args).toContain("--model");
    expect(args).toContain("haiku");
    expect(args).toContain("--output-format");
    expect(args).toContain("json");
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--tools");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--resume");
    expect(args).not.toContain("--session-id");
  });
});

describe("normalizeSuggestedPrompt and parseClaudeJsonOutput", () => {
  it("strips surrounding quotes and collapses whitespace", () => {
    expect(normalizeSuggestedPrompt('  "Run the full test suite\nnow"  ')).toBe(
      "Run the full test suite now",
    );
  });

  it("drops empty, meta-refusal, delegated-echo, and overly long outputs", () => {
    expect(normalizeSuggestedPrompt("")).toBeNull();
    expect(normalizeSuggestedPrompt("Nothing.")).toBeNull();
    expect(normalizeSuggestedPrompt("No clear next step")).toBeNull();
    expect(normalizeSuggestedPrompt("Delegated task finished")).toBeNull();
    expect(normalizeSuggestedPrompt("x".repeat(250))).toBeNull();
  });

  it("parses valid Claude JSON result and reports errors cleanly", () => {
    expect(parseClaudeJsonOutput(JSON.stringify({ is_error: false, result: "Run tests" }))).toEqual(
      { ok: true, text: "Run tests" },
    );
    expect(
      parseClaudeJsonOutput(JSON.stringify({ is_error: true, result: "Not signed in" })),
    ).toEqual({ ok: false, reason: "Not signed in" });
    expect(parseClaudeJsonOutput("not-json")).toEqual({
      ok: false,
      reason: "invalid JSON output",
    });
  });
});

describe("createClaudeCliGenerator", () => {
  it("runs a fake claude binary found on PATH, passes transcript over stdin, and parses JSON", async () => {
    const { dir } = makeFakeClaude(
      'INPUT=$(cat)\nprintf \'{"is_error":false,"subtype":"success","result":"Run the full test suite"}\'\n',
    );
    const log = { warn: vi.fn() };
    const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` };

    expect(resolveClaudeExecutable(env)).toBe(join(dir, "claude"));

    const generator = createClaudeCliGenerator({ log, env, timeoutMs: 5_000 });
    const result = await generator.generate(
      {
        threadId: "thr-1",
        turnKey: "6",
        lastUserMessage: "fix auth.ts",
        lastAssistantReply: "Fixed auth.ts and unit test passes.",
      },
      { signal: new AbortController().signal },
    );

    expect(result.text).toBe("Run the full test suite");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("logs a quiet warning and returns null when claude is missing on PATH", async () => {
    const log = { warn: vi.fn() };
    const generator = createClaudeCliGenerator({
      log,
      resolveExecutable: () => null,
    });
    const result = await generator.generate(
      {
        threadId: "thr-1",
        turnKey: "6",
        lastUserMessage: "hello",
        lastAssistantReply: "world",
      },
      { signal: new AbortController().signal },
    );
    expect(result.text).toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("logs a quiet warning and returns null on non-zero exit", async () => {
    const { dir } = makeFakeClaude('echo "auth expired" >&2\nexit 1\n');
    const log = { warn: vi.fn() };
    const generator = createClaudeCliGenerator({
      log,
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` },
      timeoutMs: 5_000,
    });
    const result = await generator.generate(
      {
        threadId: "thr-1",
        turnKey: "6",
        lastUserMessage: "hello",
        lastAssistantReply: "world",
      },
      { signal: new AbortController().signal },
    );
    expect(result.text).toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("aborts and kills the child process on timeout", async () => {
    const { dir } = makeFakeClaude("sleep 10\n");
    const log = { warn: vi.fn() };
    const generator = createClaudeCliGenerator({
      log,
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` },
      timeoutMs: 120,
    });
    const result = await generator.generate(
      {
        threadId: "thr-1",
        turnKey: "6",
        lastUserMessage: "hello",
        lastAssistantReply: "world",
      },
      { signal: new AbortController().signal },
    );
    expect(result.text).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("timed out"));
  });

  it("cancels quietly when the caller signal aborts", async () => {
    const { dir } = makeFakeClaude("sleep 10\n");
    const log = { warn: vi.fn() };
    const controller = new AbortController();
    const generator = createClaudeCliGenerator({
      log,
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` },
      timeoutMs: 5_000,
    });
    const promise = generator.generate(
      {
        threadId: "thr-1",
        turnKey: "6",
        lastUserMessage: "hello",
        lastAssistantReply: "world",
      },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 50);
    const result = await promise;
    expect(result.text).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
  });
});
