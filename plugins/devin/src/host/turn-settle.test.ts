import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { createTurnSettler } from "./turn-settle.ts";

type Timer = { at: number; fire: () => void };

/** A settler on a manual clock. `advance` fires due timers in order. */
function harness(options: { maxHoldMs?: number; graceMs?: number } = {}) {
  const out: string[] = [];
  let now = 0;
  const timers = new Set<Timer>();
  const settler = createTurnSettler({
    write: (line) => out.push(line),
    schedule: (ms, fire) => {
      const timer = { at: now + ms, fire };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    ...options,
  });
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers].filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      timers.delete(due);
      now = due.at;
      due.fire();
    }
    now = until;
  };
  return { settler, out, advance };
}

const line = (message: unknown) => JSON.stringify(message);
const delta = (threadId: string, deltas: unknown[]) =>
  line({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas } });
// Shaped as the SDK bridge emits an agent_message_chunk, fallback included.
const text = (threadId: string, value: string) =>
  delta(threadId, [
    {
      kind: "item.textDelta",
      key: { channel: "assistant" },
      channel: "agentMessage",
      text: value,
      noTurnFallback: {
        raw: { jsonrpc: "2.0", method: "session/update", params: {} },
        rawType: "agent_message_chunk",
      },
    },
  ]);
const end = (threadId: string, status = "completed") =>
  delta(threadId, [
    { kind: "item.textClose", key: { channel: "assistant" }, channel: "agentMessage" },
    { kind: "turn.boundary", status, claimIfIdle: true },
  ]);
const toolCall = (threadId: string) =>
  delta(threadId, [
    { kind: "item.toolCall", key: { toolCallId: "ctx" }, title: "context growth updated" },
  ]);
const start = (threadId: string, args: string[]) =>
  line({
    jsonrpc: "2.0",
    id: 1,
    method: "thread/start",
    params: {
      threadId,
      options: { providerOptions: { acpLaunchSpec: { command: "devin", args } } },
    },
  });

const CLOUD = ["acp", "--cloud"];
const LOCAL = ["acp"];

test("late chunks reset the grace timer without extending the hold deadline", () => {
  const { settler, out, advance } = harness();
  settler.beforeInbound(start("thr_c", CLOUD));
  settler.write(end("thr_c"));
  settler.write(toolCall("thr_c"));
  advance(1450);
  settler.write(text("thr_c", "a"));
  advance(49);
  settler.write(text("thr_c", "b"));
  assert.deepEqual(out, [text("thr_c", "a"), text("thr_c", "b")]);
  advance(1);
  assert.deepEqual(out, [text("thr_c", "a"), text("thr_c", "b"), end("thr_c"), toolCall("thr_c")]);

  // Neither of the previous grace callbacks can release the next turn.
  settler.write(end("thr_c"));
  advance(100);
  assert.equal(out.length, 4);
  settler.flush();
  advance(1500);
  assert.equal(out.length, 5);
});

test("local threads, other threads, and non-delta lines pass straight through", () => {
  const { settler, out } = harness();
  settler.beforeInbound(start("thr_l", LOCAL));
  settler.beforeInbound(start("thr_c", CLOUD));
  const result = line({ jsonrpc: "2.0", id: 1, result: { ok: true } });
  settler.write(end("thr_l"));
  settler.write(end("thr_c"));
  settler.write(result);
  settler.write("not json\n");
  settler.write(text("thr_l", "hello"));
  settler.write(end("thr_c", "cancelled"));
  assert.deepEqual(out, [end("thr_l"), result, "not json\n", text("thr_l", "hello")]);
});
