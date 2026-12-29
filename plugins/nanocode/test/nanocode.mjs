#!/usr/bin/env node
// Process boundary fixture for machines without nanocode. No model or network account.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const args = process.argv.slice(2);
if (process.env.BB_NANOCODE_POOL_TICKET || process.env.BB_NANOCODE_POOL_URL) process.exit(3);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (args.includes("--version")) {
  console.log("nanocode", process.env.VERSION ?? "1.0.0");
  process.exit(0);
}
if (args.includes("models")) {
  console.log("Codex\n  gpt-6-luna thinking low/medium/high/max default medium fast");
  process.exit(0);
}
if (args.includes("default")) {
  console.log("model gpt-6-luna saved\nthinking high saved");
  process.exit(0);
}
if (args[0] !== "exec" || !args.includes("--json")) process.exit(2);
const home = option("--home");
const session = option("--resume") ?? randomUUID();
const input = readFileSync(0, "utf8");
if (input.includes("probe endpoints")) {
  const env = process.env;
  // Nanocode 1.0 remembers custom OpenAI credentials outside --home.
  if (env.NANOCODE_OPENAI_API_KEY) {
    writeFileSync(join(env.NANOCODE_HOME, "openai-api-key"), env.NANOCODE_OPENAI_API_KEY);
  }
  writeFileSync(
    join(home, "probe.json"),
    JSON.stringify({
      directory: env.NANOCODE_HOME,
      pooled:
        env.NANOCODE_OPENAI_BASE_URL?.startsWith("http://127.0.0.1:") &&
        env.NANOCODE_ANTHROPIC_BASE_URL === env.NANOCODE_OPENAI_BASE_URL,
      vertex: env.CLAUDE_CODE_USE_VERTEX,
    }),
  );
}
appendFileSync(
  join(home, "requests.jsonl"),
  JSON.stringify({ args, input, cwd: process.cwd(), session }) + "\n",
);
// Report what this CLI got from its mcp.json and its environment.
const { TEST_SERVERS_FILE: report, BB_LOCAL_ACCESS_TOKEN: leaked } = process.env;
if (report) {
  const { mcpServers } = JSON.parse(readFileSync(join(home, "mcp.json"), "utf8"));
  writeFileSync(report, JSON.stringify({ mcpServers, leaked }));
}
let seq = 0;
function emit(type, payload) {
  process.stdout.write(
    JSON.stringify({ protocol_version: 1, request_id: session, seq: ++seq, type, payload }) + "\n",
  );
}
emit("input.accepted", { session_id: session, input });
emit("run.started", { model: option("--model") });
if (input.endsWith("hold")) {
  emit("tool.call", { tool: "exec_command", call_id: "active", arguments: { cmd: "pending" } });
  await wait(20000);
}
if (input.endsWith("slow")) await wait(200);
if (input.endsWith("auth") || input.endsWith("limit")) {
  emit("run.error", { message: input.endsWith("auth") ? "HTTP 401 Bearer secret" : "HTTP 429" });
  emit("run.failed", { status: "failed" });
  process.exitCode = 1;
} else if (input.endsWith("eof")) {
  process.stdout.write('{"protocol_version":1');
} else {
  const id = randomUUID();
  emit("reasoning.summary.delta", { text: "Checking the workspace." });
  emit("tool.call", { tool: "exec_command", call_id: id, arguments: { cmd: "printf done" } });
  emit("tool.result", {
    tool: "exec_command",
    call_id: id,
    status: "completed",
    duration_ns: 1e6,
    structured_result: { exit_code: 0, output: "done" },
  });
  emit("model.call.completed", {
    usage: {
      input_tokens: 18,
      input_tokens_details: { cached_tokens: 3 },
      output_tokens: 2,
      total_tokens: 20,
    },
  });
  if (!input.endsWith("silence")) {
    const reply = option("--resume") ? "Welcome back" : "Welcome";
    const message = { item_id: randomUUID(), text: reply };
    emit("assistant.delta", message);
    emit("assistant.message", message);
  }
  emit("run.completed", {
    status: "completed",
    usage: { input_tokens: 21, output_tokens: 3, reasoning_output_tokens: 1, total_tokens: 24 },
  });
  process.stderr.write("session " + session + "\n");
}
