import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture, turn, type Fixture } from "./cloud-fixture.ts";
import { eventually, text } from "./devin-service.ts";
import { decisionFor } from "../src/server/cloud/decisions.ts";

let f: Fixture;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  await f.close();
});

test("one live command streams and closes, a second client interrupts, and a followup reaches only the same session", async () => {
  const { service, sync } = f;
  const { id } = service.add("active", { state: "working" });
  await sync.start();
  const ref = f.ref(id),
    { events } = f.current(id);
  service.update(id, "user_message_chunk", {
    messageId: "m",
    content: text("same words"),
    _meta: { "cognition.ai/sender": { name: "Teammate" } },
  });
  service.update(id, "tool_call_update", {
    toolCallId: "m",
    status: "in_progress",
    title: "Run",
    kind: "execute",
    _meta: { "cognition.ai/command": "printf hello" },
  });
  service.update(id, "tool_call_content_chunk", {
    toolCallId: "m",
    content: { type: "content", content: text("hello") },
  });
  service.update(id, "tool_call_update", { toolCallId: "m", status: "completed" });
  await eventually(() => events.some((e) => e.kind === "item.close"));
  expect(events.filter((e) => e.kind === "item.open")).toHaveLength(1);
  expect(events.find((e) => e.kind === "item.close")).toMatchObject({
    status: "completed",
    aggregatedOutput: "hello",
  });
  expect(events.find((e) => e.kind === "input.provider")).toMatchObject({
    kind: "input.provider",
    providerItemId: "user:m",
    text: "Teammate · same words",
  });
  await sync.stop(ref);
  expect(service.count("session/cancel")).toBe(1);
  expect(events.at(-1)).toEqual({ kind: "turn.boundary", status: "interrupted" });
  expect(sync.view(ref.threadId)?.background).toBe(1);
  await sync.send(turn(ref));
  expect(service.methods.find((m) => m.method === "session/prompt")?.params).toMatchObject({
    sessionId: id,
    prompt: [text("same words")],
  });
  expect(events.filter((e) => e.kind === "input.provider")).toHaveLength(1);
  expect(events.filter((e) => e.kind === "input.accepted")).toHaveLength(1);
  await expect(sync.send(turn(ref))).rejects.toThrow(/already/);
  expect(service.count("session/prompt")).toBe(1);
  expect(service.count("session/new")).toBe(0);
  expect(service.count("session/close")).toBe(0);
  expect(service.writes).toEqual([]);
});
test("Devin's extension-only receipt uses the matching echoed client ID even when it arrives after the response", async () => {
  const { service, sync } = f;
  service.taggedReceipt = true;
  const { id } = service.add("ack");
  await sync.start();
  const ref = f.ref(id);
  await sync.send(turn(ref));
  expect(f.current(id).events.filter((d) => d.kind === "input.accepted")).toHaveLength(1);
  await eventually(() => f.current(id).events.some((d) => d.kind === "input.provider"));
  expect(f.current(id).events.filter((d) => d.kind === "input.provider")).toHaveLength(1);
  expect(f.store.uncertain(ref.threadId)).toBe(false);
  expect(service.count("session/prompt")).toBe(1);
});
test("a lost receipt never causes an automatic resend with the same or another key", async () => {
  const { service, sync } = f;
  const job = service.add("lost");
  await sync.start();
  const ref = f.ref(job.id);
  service.loseReceipt = true;
  await expect(sync.send(turn(ref))).rejects.toThrow(/confirm delivery/);
  expect(sync.view(ref.threadId)).toMatchObject({ deliveryUncertain: true, issue: null });
  await f.restart();
  await expect(f.sync.send(turn(ref, "creq_23456789ac"))).rejects.toThrow(/previous/);
  expect(service.count("session/prompt")).toBe(1);
  expect(service.count("session/cancel")).toBe(0);
  expect(service.count("session/close")).toBe(0);
});

test("a live decision outlives idle, is withdrawn by the other client, and cannot affect a later request", async () => {
  const { service, sync, questions } = f;
  const { id } = service.add("review", { state: "working" });
  await sync.start();
  service.update(id, "state_update", { state: "idle", stopReason: "end_turn" });
  service.ask(id, 71);
  await eventually(() => questions.length === 1);
  await sleep(500);
  const q = questions[0];
  expect(q?.request.payload).toMatchObject({
    kind: "approval",
    availableDecisions: ["allow_once", "deny"],
  });
  expect(q?.signal?.aborted).toBe(false);
  expect(service.responses).toHaveLength(0);
  service.push(id, {
    method: "$/cancel_request",
    params: { requestId: 71, _meta: { "cognition.ai/answeredElsewhere": true } },
  });
  await eventually(() => q?.signal?.aborted === true);
  q?.answer({ decision: "allow_once", grantedPermissions: null });
  service.ask(id, 72);
  await eventually(() => questions.length === 2);
  questions[1]?.answer({ decision: "deny" });
  await eventually(() => service.responses.length === 2);
  expect(service.responses).toMatchObject([
    { id: 71, result: { outcome: { outcome: "cancelled" } } },
    { id: 72, result: { outcome: { outcome: "selected", optionId: "no" } } },
  ]);
  expect(JSON.stringify(service.responses)).not.toContain('"yes"');
});
test("resuming a genuinely pending form with an idle state keeps the form, never replays a past approval and preserves historical IDs", async () => {
  const { service, sync, questions } = f;
  const { id } = service.add("late", { state: "blocked" });
  const request = {
    id: 14,
    method: "elicitation/create",
    params: {
      sessionId: id,
      mode: "form",
      message: "Choose a color",
      requestedSchema: {
        type: "object",
        properties: {
          answer: {
            type: "string",
            title: "Color",
            oneOf: [
              { const: "blue", title: "Blue" },
              { const: "green", title: "Green" },
            ],
          },
        },
        required: ["answer"],
      },
    },
  };
  service.noMarker = true;
  service.replay.set(id, [
    {
      method: "session/update",
      params: {
        sessionId: id,
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "source",
          content: text("old"),
          _meta: { "cognition.ai/createdAtMs": 1750000002001 },
        },
      },
    },
    request,
  ]);
  await sync.start();
  expect(questions).toHaveLength(1);
  expect(questions[0]?.signal?.aborted).toBe(false);
  expect(f.current(id).history.get("user:source")).toMatchObject({
    text: "old",
    createdAt: 1750000002001,
  });
  questions[0]?.answer({ kind: "user_answer", answers: { answer: { selected: ["blue"] } } });
  await eventually(() => service.responses.length > 0);
  expect(service.responses).toMatchObject([
    { id: 14, result: { action: "accept", content: { answer: "blue" } } },
  ]);
  service.noMarker = false;
  service.clients.get(id)?.close();
  await eventually(() => !service.clients.has(id));
  await sync.sync(true);
  expect(questions).toHaveLength(1);
  expect(f.current(id).history.size).toBe(3);
  expect(service.count("session/close")).toBe(0);
});

test("a form shows a repeated Devin question once and keeps distinct field guidance", () => {
  const message = "Which color should the mock label use?";
  const question = decisionFor({
    method: "elicitation/create",
    id: "color",
    params: {
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        properties: {
          answer: { type: "string", title: message, description: message, enum: ["Blue", "Green"] },
          reason: { type: "string", title: "Reason", description: "One sentence" },
        },
      },
    },
  });
  expect(question?.payload).toMatchObject({
    kind: "user_question",
    questions: [
      { id: "answer", prompt: message },
      { id: "reason", prompt: message + "\nReason\nOne sentence" },
    ],
  });
});

test("an approval previews a shell command without dropping other tool arguments", () => {
  const request = (rawInput: unknown) =>
    decisionFor({
      method: "session/request_permission",
      id: 44,
      params: {
        toolCall: { toolCallId: "build", title: "Run the check", rawInput },
        options: [
          { kind: "allow_once", optionId: "ok", name: "Run once" },
          { kind: "reject_once", optionId: "no", name: "Skip" },
        ],
      },
    });
  const simple = request({ command: "printf hello", cwd: "/workspace/example" });
  expect(simple?.payload).toMatchObject({
    kind: "approval",
    reason: "Run the check",
    subject: {
      kind: "command",
      command: "printf hello",
      cwd: "/workspace/example",
      sessionGrant: null,
    },
  });
  const other = request({ command: "printf hello", env: { OPTION: "enabled" } });
  expect(other?.payload).toMatchObject({
    kind: "approval",
    reason: JSON.stringify({ command: "printf hello", env: { OPTION: "enabled" } }),
    subject: { kind: "tool_use" },
  });
});

test("unsupported or ambiguous permission choices never become an allow", () => {
  const req = {
    method: "session/request_permission",
    id: 71,
    params: {
      title: "Test",
      options: [
        { kind: "allow_once", optionId: "yes", name: "Allow" },
        { kind: "allow_always", optionId: "always", name: "Always" },
        { kind: "reject_once", optionId: "no", name: "No" },
      ],
    },
  };
  const result = decisionFor(req);
  expect(result?.payload.kind).toBe("user_question");
  expect(result?.answer({ decision: "allow_once", grantedPermissions: null })).toEqual({
    outcome: { outcome: "cancelled" },
  });
  expect(
    result?.answer({ kind: "user_answer", answers: { permission: { selected: ["foreign"] } } }),
  ).toEqual({ outcome: { outcome: "cancelled" } });
  expect(
    result?.answer({ kind: "user_answer", answers: { permission: { selected: ["yes", "no"] } } }),
  ).toEqual({ outcome: { outcome: "cancelled" } });
  const ambiguous = req.params.options.map((o) => ({ ...o, optionId: "same" }));
  expect(decisionFor({ ...req, params: { ...req.params, options: ambiguous } })).toBeNull();
  expect(decisionFor({ ...req, method: "unsupported" })).toBeNull();
});

test("recovery only claims jobs still open on the remote side and an offline completion closes a lost turn", async () => {
  const { service, sync } = f;
  const open = service.add("recover", { state: "working" });
  const done = service.add("done", { state: "finished" });
  await sync.start();
  const active = f.ref(open.id),
    idle = f.ref(done.id);
  expect(await sync.recover([active, idle, { ...active, providerThreadId: "other" }])).toEqual([
    active.threadId,
  ]);
  service.clients.get(open.id)?.close();
  await eventually(() => sync.view(active.threadId)?.issue != null);
  service.change(open.id, {
    state: "finished",
    lifecycle: "suspended",
    lastTurn: "ended-elsewhere",
  });
  await sync.sync(true);
  expect(await sync.recover([active, idle])).toEqual([]);
  expect(f.current(open.id).events.filter((e) => e.kind === "turn.boundary")).toEqual([
    { kind: "turn.boundary", status: "completed" },
  ]);
  expect(service.count("session/cancel")).toBe(0);
  expect(service.count("session/close")).toBe(0);
});

test("a request for ordinary chat input ends the visible run without fabricating an approval", async () => {
  const { service, sync } = f;
  const job = service.add("chat", { state: "working" });
  await sync.start();
  service.change(job.id, { state: "blocked" });
  service.update(job.id, "agent_message", {
    messageId: "q",
    content: [text("Which repo do you mean?")],
  });
  service.update(job.id, "state_update", { state: "requires_action" });
  await eventually(() => f.current(job.id).events.some((e) => e.kind === "turn.boundary"));
  expect(sync.view(f.ref(job.id).threadId)?.state).toBe("blocked");
  expect(f.questions).toEqual([]);
  await sync.send(turn(f.ref(job.id)));
  expect(service.count("session/prompt")).toBe(1);
});
