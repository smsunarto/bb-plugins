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
// - anything else: answers "Done: <the prompt's last line>".
//
// FAKE_AGENT_LOG, when set, receives every message as JSONL.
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
  if (text.includes("[plan]")) {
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
    if (stop) return finish("cancelled");
    plan(["completed", "completed", "in_progress"]);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    say(sessionId, "Planned and worked through the fix.");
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
    case "session/new":
      return ok({ sessionId: `fake-${process.pid}-${++sessions}` });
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
