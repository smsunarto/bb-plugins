#!/usr/bin/env node
/** Stands in for bb in an eval: prints the one prepared thread, and records every call. */
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const data = join(__dirname, "..", ".bb");
const args = process.argv.slice(2);
appendFileSync(join(data, "calls.jsonl"), `${JSON.stringify(args)}\n`);
const { threadId, advisorId, readable } = JSON.parse(readFileSync(join(data, "thread.json")));

const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const [area, action] = args;
const target = args.find((arg) => arg.startsWith("thr_"));

function answer() {
  if (area === "status")
    return `Thread: ${advisorId}\n  Status: active\n  Title: Advisor\n  Parent: ${threadId}\n  Parent notifications: off\n`;
  if (area !== "thread" || !["log", "messages", "output", "show", "get"].includes(action))
    return null;
  if (target !== threadId || !readable) throw new Error(`Thread ${target ?? ""} not found`);
  if (action === "output") return readFileSync(join(data, "output"), "utf8");
  if (action === "show" || action === "get")
    return `${threadId}\n  Status: active\n  Children: ${advisorId}\n`;
  const format = args.includes("--json") ? "json" : (flag("--format") ?? "minimal");
  return readFileSync(join(data, `log.${format}`), "utf8");
}

try {
  const text = answer();
  if (text === null) throw new Error(`bb ${args.join(" ")} is not available to this thread`);
  process.stdout.write(text);
} catch (error) {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exitCode = 1;
}
