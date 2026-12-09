#!/usr/bin/env node
// A scripted ACP agent for the linear-agent end-to-end run on a bb test
// instance: no model, no network, no cost. Register it as a provider-acp
// custom agent (README "Development"). Each prompt's last line picks what it
// does:
//
// - `[ask]`: asks a form question (`elicitation/create`, two choices), which
//   bb shows as a user question; then answers "Deploying to <choice>."
// - `[permission]`: asks to run a command (`session/request_permission`),
//   which bb shows as an approval; then answers with the decision.
// - `[slow <seconds>]`: thinks, then waits that long before answering, so a
//   test can steer or stop the turn. `session/cancel` ends it at once.
// - `[plan]` anywhere in the prompt: reports a three-step plan, works 12 s,
//   reports it again with progress, then answers.
// - `[tool <name> <json arguments>]`: calls bb's plugin tool <name> through
//   the `bb-bridge` MCP server bb passes in `session/new`, as a model would,
//   reports the call as a tool call, and answers with the tool's text.
// - anything else: answers "Done: <the prompt's last line>".
//
// FAKE_AGENT_LOG, when set, receives every message as JSONL.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const LOG = process.env.FAKE_AGENT_LOG;
const log = (dir, message) => {
  if (!LOG) return;
  try {
    appendFileSync(LOG, `${JSON.stringify({ t: new Date().toISOString(), dir, message })}\n`);
  } catch {}
};
const send = (message) => {
  log("out", message);
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

let sessions = 0;
/** The MCP servers bb passed per session (`session/new`). */
const mcpServers = new Map();

/**
 * Calls one tool on a stdio MCP server, as an agent's MCP client does:
 * initialize, initialized, tools/call; then stops the server.
 */
function callMcpTool(server, name, args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const entry of server.env ?? []) env[entry.name] = entry.value;
    const child = spawn(server.command, server.args ?? [], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map();
    let id = 0;
    const call = (method, params) =>
      new Promise((done) => {
        id += 1;
        pending.set(id, done);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    createInterface({ input: child.stdout }).on("line", (line) => {
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        return;
      }
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    });
    child.on("error", reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("the MCP server did not answer in 60 s"));
    }, 60_000);
    (async () => {
      await call("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fake-agent", version: "1" },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      const reply = await call("tools/call", { name, arguments: args });
      clearTimeout(timer);
      child.kill();
      resolve(reply);
    })().catch(reject);
  });
}
let nextRequest = 1;
/** Our requests to bb awaiting an answer, by id. */
const waiting = new Map();
/** Running prompts by session: cancelling one ends its wait. */
const running = new Map();

const request = (method, params) =>
  new Promise((resolve) => {
    const id = `agent-${nextRequest++}`;
    waiting.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });

const update = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
const say = (sessionId, text) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const think = (sessionId, text) =>
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });

/** `[plan]`: a three-step plan, reported twice with progress; ends early when cancelled. */
async function runPlan(sessionId, cancelled) {
  const plan = (statuses) =>
    update(sessionId, {
      sessionUpdate: "plan",
      entries: ["Read the issue", "Fix the redirect", "Run the tests"].map((content, i) => ({
        content,
        priority: "medium",
        status: statuses[i],
      })),
    });
  plan(["completed", "in_progress", "pending"]);
  const stop = await Promise.race([
    cancelled.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 12_000)),
  ]);
  if (stop) return "cancelled";
  plan(["completed", "completed", "in_progress"]);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  say(sessionId, "Planned and worked through the fix.");
  return "end_turn";
}

/** `[tool <name> <json>]`: one call to a bb plugin tool through bb-bridge, reported as a tool call. */
async function runTool(sessionId, name, raw) {
  const server = (mcpServers.get(sessionId) ?? []).find((entry) => entry.name === "bb-bridge");
  if (!server) {
    say(sessionId, "No bb-bridge MCP server in this session.");
    return;
  }
  const toolCallId = `tool-${Date.now()}`;
  const args = JSON.parse(raw);
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId,
    title: name,
    kind: "other",
    status: "in_progress",
    rawInput: args,
  });
  try {
    const reply = await callMcpTool(server, name, args);
    const text = (reply.result?.content ?? []).map((part) => part.text ?? "").join("\n");
    const failed = reply.error !== undefined || reply.result?.isError === true;
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: failed ? "failed" : "completed",
      content: [{ type: "content", content: { type: "text", text } }],
    });
    say(sessionId, `${name} ${failed ? "failed" : "answered"}: ${text || reply.error?.message}`);
  } catch (error) {
    say(sessionId, `${name} could not run: ${error.message}`);
  }
}

async function prompt(message) {
  const sessionId = message.params?.sessionId;
  const text = (message.params?.prompt ?? [])
    .map((block) => block.text ?? block.resource?.text ?? "")
    .join("\n");
  const last =
    text
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .findLast(Boolean) ?? "";
  let cancel;
  const cancelled = new Promise((resolve) => {
    cancel = resolve;
  });
  running.set(sessionId, cancel);
  const finish = (stopReason) => {
    running.delete(sessionId);
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason } });
  };
  if (last === "[ask]") {
    think(sessionId, "I need to know where to deploy.");
    const answer = await request("elicitation/create", {
      sessionId,
      mode: "form",
      message: "Where should I deploy the fix?",
      requestedSchema: {
        type: "object",
        properties: {
          target: {
            type: "string",
            title: "Deploy target",
            oneOf: [
              { const: "staging", title: "Staging" },
              { const: "production", title: "Production" },
            ],
          },
        },
        required: ["target"],
      },
    });
    const choice = answer?.content?.target ?? answer?.action ?? "nowhere";
    say(sessionId, `Deploying to ${choice}.`);
    return finish("end_turn");
  }
  if (last === "[permission]") {
    const answer = await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-1", title: "Run deploy script", kind: "execute" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    say(sessionId, `Permission: ${answer?.outcome?.optionId ?? answer?.outcome?.outcome}.`);
    return finish("end_turn");
  }
  if (text.includes("[plan]")) return finish(await runPlan(sessionId, cancelled));
  const tool = /^\[tool (\S+) (.*)\]$/.exec(last);
  if (tool) {
    await runTool(sessionId, tool[1], tool[2]);
    return finish("end_turn");
  }
  const slow = /^\[slow (\d+)\]$/.exec(last);
  if (slow) {
    think(sessionId, "Working through a long task.");
    const stop = await Promise.race([
      cancelled.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), Number(slow[1]) * 1000)),
    ]);
    if (stop) return finish("cancelled");
    say(sessionId, "Finished the long task.");
    return finish("end_turn");
  }
  say(sessionId, `Done: ${last.slice(0, 200)}`);
  return finish("end_turn");
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  log("in", message);
  if (message.method === undefined) {
    // An answer to one of our requests.
    waiting.get(message.id)?.(message.result ?? null);
    waiting.delete(message.id);
    return;
  }
  if (message.method === "session/cancel") {
    running.get(message.params?.sessionId)?.();
    return;
  }
  if (message.id === undefined) return;
  const ok = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize":
      return ok({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
        },
        authMethods: [],
      });
    case "authenticate":
    case "session/set_mode":
    case "session/set_model":
    case "session/set_config_option":
      return ok({});
    case "session/new": {
      const id = `fake-${process.pid}-${++sessions}`;
      mcpServers.set(id, message.params?.mcpServers ?? []);
      return ok({ sessionId: id });
    }
    case "session/prompt":
      void prompt(message);
      return;
    default:
      return send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` },
      });
  }
});
