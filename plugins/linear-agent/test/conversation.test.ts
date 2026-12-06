/**
 * Phase 3, the conversation: follow-ups, stop, questions and keepalive, with
 * a fake Linear (agentLinear) and a fake thread source (threadWorld). Each
 * done-means item of BBP-304 has its tests here; the restart tests reload the
 * plugin on the same store mid-step.
 */
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vitest";
import {
  bbOnlyNotice,
  classifyInteraction,
  decodePrompted,
  followUpMarker,
  resolutionFor,
} from "../src/server/conversation.ts";
import { sessionInbox } from "../src/server/inbox.ts";
import { Linear } from "../src/server/linear.ts";
import { HEARTBEAT_MS, threadMirror } from "../src/server/mirror.ts";
import { linearAgentPlugin } from "../src/server/server.ts";
import { openStore } from "../src/server/store.ts";
import {
  agentLinear,
  appendEvent,
  createdEvent,
  type LinearScript,
  sessionServices,
  sleep,
  type Started,
  startPlugin,
  status,
  threadSdk,
  threadWorld,
  waitFor,
} from "./session-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function start(options: Parameters<typeof startPlugin>[0] = {}) {
  const started = await startPlugin(options);
  cleanups.push(started.stop);
  return started;
}

/** Restarts the plugin on the same store, as a bb reload does, and runs its services. */
async function restart(started: Started) {
  const reloaded = await started.loaded.harness.lifecycle.reload(
    linearAgentPlugin({ fetch: started.linear.fetch, now: () => Date.now() }),
  );
  const services = sessionServices(reloaded.harness).map((name) =>
    reloaded.harness.behavior.runService(name),
  );
  cleanups.push(async () => {
    for (const service of services) service.controller.abort();
    await Promise.allSettled(services.map((service) => service.done));
  });
  return { ...reloaded, store: openStore(reloaded.bb.storage) };
}

/** A `prompted` event: a follow-up, an answer, or (with `stop`) a stop. */
function promptedEvent(
  activityId: string,
  body: string | null,
  options: { stop?: boolean; sessionId?: string; at?: number } = {},
) {
  const at = options.at ?? Date.now();
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "prompted",
    organizationId: "org-1",
    oauthClientId: "client-123",
    appUserId: "app-user-1",
    createdAt: new Date(at).toISOString(),
    webhookTimestamp: at,
    webhookId: "webhook-1",
    agentSession: { id: options.sessionId ?? "session-1", status: "active" },
    agentActivity: {
      id: activityId,
      agentSessionId: options.sessionId ?? "session-1",
      createdAt: new Date(at).toISOString(),
      ...(body === null ? {} : { body, content: { type: "prompt", body } }),
      ...(options.stop ? { signal: "stop" } : {}),
      user: { id: "user-1", name: "Jane Doe" },
    },
  });
}

const thread = (status: "active" | "idle" = "active") =>
  makeThreadResponse({ id: "thr_1", status, environmentId: "env_thr_1" });

/** A started session whose thread `thr_1` runs; returns once Linear has the link. */
async function running(options: Parameters<typeof startPlugin>[0] = {}) {
  const started = await start(options);
  await started.deliver(createdEvent(Date.now()));
  await waitFor(
    () => started.linear.opsNamed("AgentSessionUpdate").length,
    (n) => n >= 1,
  );
  return started;
}

const sessionRow = (started: Started) => started.loaded.store.session("session-1")!;

/** A user question with two options, as bb reports an ACP form elicitation. */
function question(id = "pint_q1", overrides: Record<string, unknown> = {}) {
  return {
    id,
    threadId: "thr_1",
    status: "pending",
    statusReason: null,
    createdAt: Date.now(),
    resolvedAt: null,
    turnId: "turn-q",
    providerId: "acp-fake",
    providerThreadId: "p",
    providerRequestId: "r",
    payload: {
      kind: "user_question",
      questions: [
        {
          id: "target",
          prompt: "Where should I deploy the fix?",
          shortLabel: "Deploy target",
          multiSelect: false,
          allowFreeText: false,
          required: true,
          options: [
            { value: "staging", label: "Staging" },
            { value: "production", label: "Production" },
          ],
        },
      ],
    },
    resolution: null,
    ...overrides,
  };
}

/** Raises `interaction` on thread thr_1, as bb does. */
async function raise(started: Started, interaction: ReturnType<typeof question>) {
  const list = started.world.interactions.get("thr_1") ?? [];
  started.world.interactions.set("thr_1", [...list, interaction]);
  await started.loaded.harness.behavior.emitThreadEvent("interaction.pending", {
    thread: thread(),
    interaction,
  } as never);
}

describe("follow-ups (done-means 1)", () => {
  test("a follow-up steers the thread once, is acknowledged within seconds, and its turn's reply posts once", async () => {
    const started = await running();
    const sentAt = Date.now();
    await started.deliver(promptedEvent("act-1", "Also fix the logout redirect."));
    const [send] = await waitFor(
      () => started.world.sends,
      (s) => s.length === 1,
    );
    expect(send).toMatchObject({ threadId: "thr_1", mode: "steer-if-active" });
    expect(send!.text).toContain("Also fix the logout redirect.");
    expect(send!.text).toContain("Jane Doe");
    expect(send!.text).toContain(followUpMarker("act-1"));
    const ack = await waitFor(
      () =>
        started.linear
          .of("session-1")
          .find((a) => a.content.body === "Passing your message to the bb thread."),
      (a) => a !== undefined,
    );
    expect(ack!.at - sentAt).toBeLessThan(10_000);
    expect(ack!.content.type).toBe("thought");

    // The steered turn ends: its reply goes through the exactly-once final path.
    appendEvent(started.world, "thr_1", {
      type: "turn/started",
      data: {},
      scope: { kind: "turn", turnId: "t2" },
    });
    appendEvent(started.world, "thr_1", {
      type: "item/completed",
      data: { item: { type: "agentMessage", id: "m", text: "Fixed logout too." } },
      scope: { kind: "turn", turnId: "t2" },
    });
    appendEvent(started.world, "thr_1", {
      type: "turn/completed",
      data: { status: "completed" },
      scope: { kind: "turn", turnId: "t2" },
    });
    await started.loaded.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thread("idle"),
      lastAssistantText: "Fixed logout too.",
    } as never);
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    await sleep(300);
    expect(
      started.linear.of("session-1").filter((a) => a.content.body === "Fixed logout too."),
    ).toHaveLength(1);
    expect(started.world.sends).toHaveLength(1);
  });

  test("a duplicate or replayed prompted event never sends twice", async () => {
    const started = await running();
    const body = promptedEvent("act-dup", "Run the tests.");
    await started.deliver(body, "delivery-a");
    await started.deliver(body, "delivery-a");
    await waitFor(
      () => started.world.sends.length,
      (n) => n === 1,
    );
    // A replay with a new delivery id and new bytes, same Linear activity.
    await started.deliver(
      promptedEvent("act-dup", "Run the tests.", { at: Date.now() + 5 }),
      "delivery-b",
    );
    await sleep(500);
    expect(started.world.sends).toHaveLength(1);
    expect(
      started.linear
        .of("session-1")
        .filter((a) => a.content.body?.toString().startsWith("Passing")),
    ).toHaveLength(1);
    expect(started.loaded.store.pendingEvents(10)).toEqual([]);
  });

  test("a follow-up that arrives before the thread starts waits for it, then goes once", async () => {
    const world = threadWorld({ spawnDelayMs: 400 });
    const started = await start({ world });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-early", "Use the v2 API."));
    await waitFor(
      () => started.linear.of("session-1").map((a) => a.content.body),
      (bodies) => bodies.includes("bb will pass this on once its thread starts."),
    );
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    expect(world.sends[0]!.text).toContain("Use the v2 API.");
    await sleep(300);
    expect(world.sends).toHaveLength(1);
  });

  test("a follow-up to a session with no thread gets one response and reaches no thread", async () => {
    const started = await start({ settings: { defaultProject: "", projectMap: "" } });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => sessionRow(started)?.state,
      (state) => state === "failed",
    );
    await started.deliver(promptedEvent("act-x", "Hello?"));
    const reply = await waitFor(
      () =>
        started.linear
          .of("session-1")
          .filter((a) => a.content.body?.toString().includes("could not pass this on")),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.type).toBe("response");
    await sleep(300);
    expect(started.world.sends).toHaveLength(0);
  });

  test("a follow-up waiting on a thread that never starts gets one response when the session fails", async () => {
    const started = await start({
      services: false,
      settings: { defaultProject: "", projectMap: "" },
    });
    started.run(["webhook-listener"]);
    await started.deliver(createdEvent(Date.now()));
    await started.deliver(promptedEvent("act-wait-fail", "Use the v2 API."));
    await waitFor(
      () => started.loaded.store.pendingEvents(10).length,
      (n) => n === 2,
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => sessionRow(started)?.state,
      (state) => state === "failed",
    );
    const reply = await waitFor(
      () =>
        started.linear
          .of("session-1")
          .filter((a) => a.content.body?.toString().includes("could not pass this on")),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.type).toBe("response");
    await sleep(300);
    expect(started.world.sends).toHaveLength(0);
  });

  test("a follow-up after a failed turn whose thread then fails posts that error too", async () => {
    const started = await running();
    appendEvent(started.world, "thr_1", {
      type: "turn/started",
      data: {},
      scope: { kind: "turn", turnId: "t1" },
    });
    appendEvent(started.world, "thr_1", {
      type: "turn/completed",
      data: { status: "failed", error: { message: "model overloaded" } },
      scope: { kind: "turn", turnId: "t1" },
    });
    await started.loaded.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thread("idle"),
      lastAssistantText: null,
    } as never);
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "error"),
      (e) => e.length === 1,
    );
    await started.deliver(promptedEvent("act-retry", "Try that again."));
    await waitFor(
      () => started.world.sends.length,
      (n) => n === 1,
    );
    // bb fails the thread before the new turn starts.
    started.world.status.set("thr_1", "error");
    await started.loaded.harness.behavior.emitThreadEvent("thread.failed", {
      thread: thread("error" as never),
      error: "provider failed to launch",
    } as never);
    const errors = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "error"),
      (e) => e.length === 2,
      // Well inside the scheduler's 5 s stuck guard: the error goes in the same step.
      3000,
    );
    expect(errors[1]!.content.body).toMatch(/provider failed to launch/);
  });

  test("a send bb refuses for now is retried until it goes, once", async () => {
    const world = threadWorld();
    world.failCalls.set("send", 2);
    const started = await running({ world });
    await started.deliver(promptedEvent("act-r", "Try again."));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
      15_000,
    );
    await sleep(300);
    expect(world.sends).toHaveLength(1);
  }, 20_000);
});

describe("stop (done-means 2)", () => {
  test("a stop stops the thread and posts one response; the stopped turn posts nothing more", async () => {
    const world = threadWorld();
    const started = await running({ world });
    // A turn runs.
    appendEvent(world, "thr_1", {
      type: "turn/started",
      data: {},
      scope: { kind: "turn", turnId: "t1" },
    });
    await started.loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 1,
    } as never);
    await waitFor(
      () => sessionRow(started).turnState,
      (state) => state === "open",
    );
    await started.deliver(promptedEvent("act-stop", null, { stop: true }));
    await waitFor(
      () => world.stops,
      (s) => s.length === 1,
    );
    // bb interrupts the turn after the stop; its end and a late step must not reach Linear.
    appendEvent(world, "thr_1", {
      type: "item/completed",
      data: {
        item: {
          type: "commandExecution",
          id: "c",
          command: "rm -rf build",
          status: "completed",
          exitCode: 0,
        },
      },
      scope: { kind: "turn", turnId: "t1" },
    });
    appendEvent(world, "thr_1", {
      type: "turn/completed",
      data: { status: "interrupted" },
      scope: { kind: "turn", turnId: "t1" },
    });
    await started.loaded.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thread("idle"),
      lastAssistantText: null,
    } as never);
    const replies = await waitFor(
      () =>
        started.linear
          .of("session-1")
          .filter((a) => a.content.type === "response" || a.content.type === "error"),
      (r) => r.length >= 1,
    );
    await sleep(600);
    const after = started.linear.of("session-1");
    expect(
      after.filter((a) => a.content.type === "response" || a.content.type === "error"),
    ).toHaveLength(1);
    expect(replies[0]!.content).toMatchObject({
      type: "response",
      body: expect.stringMatching(/^Stopped\./),
    });
    // Nothing after the stop's response.
    expect(after.at(-1)!.content.type).toBe("response");
    expect(world.stops).toEqual(["thr_1"]);

    // A follow-up after the stop resumes normally.
    await started.deliver(promptedEvent("act-after", "Continue, but skip the cleanup."));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
  });

  test("a stop before the thread spawned cancels the spawn", async () => {
    const world = threadWorld();
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    await started.deliver(createdEvent(Date.now()));
    await started.deliver(promptedEvent("act-stop-0", null, { stop: true }));
    await waitFor(
      () => started.loaded.store.pendingEvents(10).length,
      (n) => n === 2,
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => sessionRow(started)?.state,
      (state) => state === "stopped",
    );
    const reply = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.body).toMatch(/^Stopped before bb started a thread/);
    await sleep(500);
    expect(world.spawns).toHaveLength(0);
    expect(started.linear.opsNamed("IssueMove")).toHaveLength(0);
  });

  test("a stop that arrives before its session's created event still cancels the spawn", async () => {
    const world = threadWorld();
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    // Hookdeck redelivered the created event after the stop.
    await started.deliver(promptedEvent("act-stop-1", null, { stop: true }));
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => started.loaded.store.pendingEvents(10).length,
      (n) => n === 2,
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => sessionRow(started)?.state,
      (state) => state === "stopped",
    );
    await sleep(500);
    expect(world.spawns).toHaveLength(0);
  });

  test("a stop during the spawn stops the new thread at once and leaves the issue unmoved", async () => {
    const world = threadWorld({ spawnDelayMs: 300 });
    let deliverStop: () => void = () => {};
    world.onSpawn = () => deliverStop();
    const started = await start({ world });
    deliverStop = () => void started.deliver(promptedEvent("act-stop-2", null, { stop: true }));
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => world.stops,
      (s) => s.length === 1,
    );
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    await sleep(500);
    expect(world.spawns).toHaveLength(1);
    expect(started.linear.opsNamed("IssueMove")).toHaveLength(0);
    expect(
      started.linear.of("session-1").filter((a) => a.content.type === "response"),
    ).toHaveLength(1);
  });

  test("a stop for a session that fails before its thread starts says so, once", async () => {
    const started = await start({
      services: false,
      settings: { defaultProject: "", projectMap: "" },
    });
    started.run(sessionServices(started.loaded.harness));
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => sessionRow(started)?.state,
      (state) => state === "failed",
    );
    await started.deliver(promptedEvent("act-stop-f", null, { stop: true }));
    const reply = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.body).toMatch(/^Stopped before bb started a thread/);
    await sleep(500);
    expect(
      started.linear.of("session-1").filter((a) => a.content.type === "response"),
    ).toHaveLength(1);
    expect(started.world.spawns).toHaveLength(0);
    expect(started.world.stops).toHaveLength(0);
    expect(sessionRow(started).state).toBe("failed");
  });

  test("a stop bb is still carrying out says so", async () => {
    const world = threadWorld({ stopStatus: "stopping" });
    const started = await running({ world });
    await started.deliver(promptedEvent("act-stop-s", null, { stop: true }));
    const reply = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.body).toMatch(/^Stopping\./);
  });

  test("while the mirror's read of the thread hangs, a follow-up and a stop still go", async () => {
    let release = () => {};
    const world = threadWorld();
    cleanups.push(() => release());
    const started = await running({ world });
    world.holdEvents.set("thr_1", new Promise<void>((resolve) => (release = resolve)));
    const reads = world.eventReads.length;
    await started.loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 1,
    } as never);
    await waitFor(
      () => world.eventReads.length,
      (n) => n > reads,
    );
    await started.deliver(promptedEvent("act-h1", "Also check the logs."));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    await waitFor(
      () => started.linear.of("session-1").map((a) => a.content.body),
      (bodies) => bodies.includes("Passing your message to the bb thread."),
    );
    await started.deliver(promptedEvent("act-h2", null, { stop: true }));
    await waitFor(
      () => world.stops,
      (s) => s.length === 1,
    );
    release();
    const reply = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.body).toMatch(/^Stopped\./);
  });

  test("a stop during a slow read: the stopped turn's failure posts no error", async () => {
    let release = () => {};
    const world = threadWorld();
    cleanups.push(() => release());
    const started = await running({ world });
    appendEvent(world, "thr_1", {
      type: "turn/started",
      data: {},
      scope: { kind: "turn", turnId: "t1" },
    });
    await started.loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 1,
    } as never);
    await waitFor(
      () => sessionRow(started).turnState,
      (state) => state === "open",
    );
    // The turn fails, and the mirror's read of that hangs until after the stop.
    appendEvent(world, "thr_1", {
      type: "turn/completed",
      data: { status: "failed", error: { message: "interrupted mid-command" } },
      scope: { kind: "turn", turnId: "t1" },
    });
    world.holdEvents.set("thr_1", new Promise<void>((resolve) => (release = resolve)));
    const reads = world.eventReads.length;
    await started.loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 2,
    } as never);
    await waitFor(
      () => world.eventReads.length,
      (n) => n > reads,
    );
    await started.deliver(promptedEvent("act-stop-r", null, { stop: true }));
    await waitFor(
      () => world.stops,
      (s) => s.length === 1,
    );
    await waitFor(
      () => sessionRow(started).quietThroughSeq,
      (seq) => seq !== null && seq < Number.MAX_SAFE_INTEGER,
    );
    release();
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    await sleep(600);
    expect(started.linear.of("session-1").filter((a) => a.content.type === "error")).toEqual([]);
  });

  test("a stop supersedes a follow-up still waiting to go, and says so", async () => {
    const world = threadWorld();
    world.failCalls.set("send", 50);
    const started = await running({ world });
    await started.deliver(promptedEvent("act-wait", "Please also update docs."));
    await waitFor(
      () => started.loaded.store.prompt("act-wait")?.attempts ?? 0,
      (n) => n >= 1,
    );
    await started.deliver(promptedEvent("act-stop-3", null, { stop: true }));
    const reply = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.body).toMatch(/A follow-up sent before the stop was not passed on/);
    expect(started.loaded.store.prompt("act-wait")).toMatchObject({
      status: "done",
      outcome: "superseded",
    });
    world.failCalls.set("send", 0);
    await sleep(500);
    expect(world.sends).toHaveLength(0);
  });
});

describe("questions (done-means 3)", () => {
  test("a closed question is relayed with select, and the reply resolves it in bb", async () => {
    const world = threadWorld();
    const started = await running({ world });
    await raise(started, question());
    const [ask] = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
      (e) => e.length === 1,
    );
    expect(ask!.content.body).toContain("Where should I deploy the fix?");
    expect(ask).toMatchObject({
      signal: "select",
      signalMetadata: {
        options: [
          { label: "Staging", value: "Staging" },
          { label: "Production", value: "Production" },
        ],
      },
    });
    await started.deliver(promptedEvent("act-ans", "Production"));
    await waitFor(
      () => world.resolves.length,
      (n) => n === 1,
    );
    expect(world.resolves[0]).toEqual({
      threadId: "thr_1",
      interactionId: "pint_q1",
      resolution: { kind: "user_answer", answers: { target: { selected: ["production"] } } },
    });
    await waitFor(
      () => started.linear.of("session-1").map((a) => a.content.body),
      (b) => b.includes("Passing your answer to bb."),
    );
    expect(world.sends).toHaveLength(0);
  });

  test("a reply written before the question reached Linear is a follow-up, not an answer", async () => {
    const world = threadWorld();
    const started = await running({ world });
    const before = Date.now() - 2_000;
    await raise(started, question());
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation").length,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-early-ans", "Production", { at: before }));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    expect(world.resolves).toHaveLength(0);
  });

  test("a reply that names no option asks again, and resolves nothing", async () => {
    const world = threadWorld();
    const started = await running({ world });
    await raise(started, question());
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation").length,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-vague", "the usual place"));
    const asks = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
      (e) => e.length === 2,
    );
    expect(asks[1]!.content.body).toContain("1. Staging");
    expect(world.resolves).toHaveLength(0);
    await started.deliver(promptedEvent("act-2", "2"));
    await waitFor(
      () => world.resolves.length,
      (n) => n === 1,
    );
    expect(world.resolves[0]!.resolution).toEqual({
      kind: "user_answer",
      answers: { target: { selected: ["production"] } },
    });
  });

  test("a question answered in bb first: the Linear reply goes on as a follow-up", async () => {
    const world = threadWorld();
    const started = await running({ world });
    const q = question();
    await raise(started, q);
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation").length,
      (n) => n === 1,
    );
    q.status = "resolved";
    await started.deliver(promptedEvent("act-late", "Staging"));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    expect(world.sends[0]!.text).toContain("Staging");
    expect(world.resolves).toHaveLength(0);
  });

  const bbOnly: Array<[string, Record<string, unknown>]> = [
    [
      "a command approval",
      {
        payload: {
          kind: "approval",
          availableDecisions: ["allow_once", "deny"],
          reason: null,
          subject: {
            kind: "command",
            itemId: "i",
            command: "curl -H 'Authorization: Bearer sk-live-secret'",
            cwd: null,
            actions: [],
            sessionGrant: null,
          },
        },
      },
    ],
    [
      "a plan approval",
      {
        payload: {
          kind: "approval",
          availableDecisions: ["allow_once", "deny"],
          reason: null,
          subject: {
            kind: "plan",
            itemId: "i",
            plan: "Rewrite the auth module",
            planFilePath: null,
          },
        },
      },
    ],
    [
      "a plugin form (secret or sudo)",
      {
        origin: { kind: "plugin", pluginId: "secrets", rendererId: "r" },
        payload: { kind: "plugin", title: "Enter GITHUB_TOKEN", data: {} },
      },
    ],
    [
      "a question asking for a credential",
      {
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "k",
              prompt: "Paste your npm token",
              multiSelect: false,
              allowFreeText: true,
              required: true,
            },
          ],
        },
      },
    ],
    [
      "an MCP elicitation of an unknown kind",
      {
        payload: {
          kind: "mcp/elicitation",
          title: "Sign in",
          data: { url: "https://auth.example.com" },
        },
      },
    ],
  ];

  test.each(bbOnly)(
    "%s is never relayed: a notice links to bb, and a reply never answers it",
    async (_name, overrides) => {
      const world = threadWorld();
      const started = await running({ world });
      await raise(started, question("pint_secret", overrides as never));
      const [notice] = await waitFor(
        () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
        (r) => r.length === 1,
      );
      expect(notice!.content.body).toMatch(/waiting for an answer in bb/);
      expect(notice!.content.body).toContain(sessionRow(started).threadUrl ?? "Answer it in bb.");
      const posted = JSON.stringify(started.linear.activities);
      for (const leak of [
        "sk-live-secret",
        "Rewrite the auth module",
        "GITHUB_TOKEN",
        "npm token",
        "auth.example.com",
      ]) {
        expect(posted).not.toContain(leak);
      }
      expect(
        started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
      ).toHaveLength(0);
      await started.deliver(promptedEvent("act-try", "hunter2"));
      await waitFor(
        () => world.sends.length,
        (n) => n === 1,
      );
      expect(world.resolves).toHaveLength(0);
    },
  );

  test("a question pending while bb was away is found at start and relayed", async () => {
    const world = threadWorld();
    const started = await running({ world });
    world.interactions.set("thr_1", [question("pint_away")]);
    await restart(started);
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
      (e) => e.length === 1,
    );
  });
});

describe("durability (done-means 5)", () => {
  test("a restart mid-send finds the follow-up in the thread and never sends it again", async () => {
    const world = threadWorld();
    const started = await running({ world });
    await started.deliver(promptedEvent("act-crash", "Bump the version."));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    // Rewind as a crash would leave it, then restart.
    started.loaded.store.patchPrompt(
      "act-crash",
      { status: "sending", dueAt: Date.now() },
      Date.now(),
    );
    const reloaded = await restart(started);
    await waitFor(
      () => reloaded.store.prompt("act-crash")?.status,
      (s) => s === "done",
    );
    expect(world.sends).toHaveLength(1);
    expect(reloaded.store.prompt("act-crash")?.outcome).toBe("sent");
  });

  test("a restart before the send went out sends it once", async () => {
    const world = threadWorld();
    const started = await running({ world, services: true });
    started.loaded.store.insertPrompt(
      {
        activityId: "act-lost",
        sessionId: "session-1",
        eventSeq: 99,
        kind: "message",
        body: "Add a changelog entry.",
        author: null,
        linearAt: Date.now(),
      },
      Date.now(),
    );
    started.loaded.store.patchPrompt("act-lost", { status: "sending", sendFromSeq: 0 }, Date.now());
    await restart(started);
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    await sleep(300);
    expect(world.sends).toHaveLength(1);
  });

  test("a restart mid-answer does not resolve twice", async () => {
    const world = threadWorld();
    const started = await running({ world });
    const q = question("pint_mid");
    await raise(started, q);
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation").length,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-mid", "Staging"));
    await waitFor(
      () => world.resolves.length,
      (n) => n === 1,
    );
    // As if bb stopped after the resolve, before the prompt was marked done.
    started.loaded.store.patchPrompt(
      "act-mid",
      { status: "answering", interactionId: "pint_mid", dueAt: Date.now() },
      Date.now(),
    );
    const reloaded = await restart(started);
    await waitFor(
      () => reloaded.store.prompt("act-mid")?.status,
      (s) => s === "done",
    );
    expect(reloaded.store.prompt("act-mid")?.outcome).toBe("answered");
    expect(world.resolves).toHaveLength(1);
    expect(world.sends).toHaveLength(0);
  });

  test("a restart mid-stop stops once more and posts one response", async () => {
    const world = threadWorld();
    world.failCalls.set("stop", 100);
    const started = await running({ world });
    await started.deliver(promptedEvent("act-stop-r", null, { stop: true }));
    await waitFor(
      () => started.loaded.store.prompt("act-stop-r")?.attempts ?? 0,
      (n) => n >= 1,
    );
    // Silent while the stop is in flight.
    expect(sessionRow(started).quietThroughSeq).toBe(Number.MAX_SAFE_INTEGER);
    world.failCalls.set("stop", 0);
    const reloaded = await restart(started);
    await waitFor(
      () => reloaded.store.prompt("act-stop-r")?.status,
      (s) => s === "done",
    );
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    await sleep(300);
    expect(
      started.linear.of("session-1").filter((a) => a.content.type === "response"),
    ).toHaveLength(1);
    expect(reloaded.store.session("session-1")!.quietThroughSeq).toBeLessThan(
      Number.MAX_SAFE_INTEGER,
    );
  });

  test("status lists what the conversation still owes", async () => {
    const world = threadWorld();
    world.failCalls.set("send", 100);
    const started = await running({ world });
    await started.deliver(promptedEvent("act-s", "Hi"));
    await waitFor(
      async () => (await status(started.loaded.harness)).sessions.list[0]?.pending ?? [],
      (pending) => pending.includes("follow-up"),
    );
  });
});

/** One running session `s` on thread `th`, its mirror stepped by hand on a clock tests move. */
async function lanes(script: LinearScript = {}) {
  const world = threadWorld();
  const linear = agentLinear(script);
  const started = await startPlugin({ services: false, linear, world });
  cleanups.push(started.stop);
  let t = Date.now();
  const now = () => t;
  const { store } = started.loaded;
  store.insertSession(
    {
      sessionId: "s",
      organizationId: "org-1",
      eventSeq: 1,
      webhookTimestamp: t,
      sessionUrl: null,
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      issueTitle: null,
      teamKey: "ENG",
    },
    t,
  );
  store.patchSession(
    "s",
    {
      state: "running",
      threadId: "th",
      environmentId: "env",
      threadUrl: "http://bb/threads/th",
      ackDueAt: null,
      ackAt: t,
      linksSet: true,
      issueRead: true,
      issueChecked: true,
    },
    t,
  );
  const layer = Linear.layer({ store, now, fetch: linear.fetch } as never);
  const mirror = threadMirror({ store, now, sdk: threadSdkFor(world), secrets: () => [] });
  return {
    world,
    linear,
    store,
    mirror,
    row: () => store.session("s")!,
    advance: (ms: number) => (t += ms),
    run: <A, E>(effect: Effect.Effect<A, E, Linear>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, never>),
    inbox: sessionInbox({ store, now, sdk: threadSdkFor(world), secrets: () => [] }),
  };
}

const threadSdkFor = (world: ReturnType<typeof threadWorld>) => threadSdk(world) as never;

describe("keepalive (done-means 4)", () => {
  test("a long quiet turn gets an ephemeral heartbeat thought before Linear's 30 minutes", async () => {
    const x = await lanes();
    x.world.events.set("th", [
      { seq: 1, type: "turn/started", data: {}, scope: { kind: "turn", turnId: "t" } },
    ]);
    await x.run(x.mirror.step(x.row()));
    expect(x.row().turnState).toBe("open");
    x.advance(HEARTBEAT_MS - 1_000);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s")).toHaveLength(0);
    // The mirror wakes itself for the heartbeat.
    expect(x.row().mirrorDueAt).not.toBeNull();
    x.advance(1_000);
    await x.run(x.mirror.step(x.row()));
    const [beat] = x.linear.of("s");
    expect(beat).toMatchObject({ content: { type: "thought" }, ephemeral: true });
    // The next one is another 20 minutes away, so a 30-minute gap never happens.
    expect(x.row().mirrorDueAt! - x.row().lastActivityAt!).toBe(HEARTBEAT_MS);
  });

  test("a refused heartbeat is tried again a minute later", async () => {
    const x = await lanes({ fail: { AgentActivityCreate: [{ status: 500 }] } });
    x.world.events.set("th", [
      { seq: 1, type: "turn/started", data: {}, scope: { kind: "turn", turnId: "t" } },
    ]);
    await x.run(x.mirror.step(x.row()));
    x.advance(HEARTBEAT_MS);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s")).toHaveLength(0);
    x.advance(60_000);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s")).toHaveLength(1);
  });

  test("no heartbeat while a question waits on a person, or after a stop", async () => {
    const x = await lanes();
    x.world.events.set("th", [
      { seq: 1, type: "turn/started", data: {}, scope: { kind: "turn", turnId: "t" } },
    ]);
    await x.run(x.mirror.step(x.row()));
    x.store.insertInteraction(
      {
        interactionId: "i1",
        sessionId: "s",
        threadId: "th",
        turnId: "t",
        relay: false,
        reason: "approval",
        spec: null,
        reply: bbOnlyNotice("i1", "approval", null),
      },
      Date.now(),
    );
    x.world.interactions.set("th", [{ id: "i1", status: "pending" }]);
    await x.run(x.mirror.step(x.row()));
    const notices = x.linear.of("s").length;
    x.advance(HEARTBEAT_MS * 2);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s")).toHaveLength(notices);
    x.store.setInteractionStatus("i1", "gone", Date.now());
    x.store.patchSession("s", { quietThroughSeq: 5 }, Date.now());
    x.advance(HEARTBEAT_MS * 2);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s")).toHaveLength(notices);
  });
});

describe("rules", () => {
  test("decodePrompted reads a follow-up, a stop, and refuses an empty one", () => {
    expect(decodePrompted(promptedEvent("a", "hi"))).toMatchObject({
      sessionId: "session-1",
      activityId: "a",
      kind: "message",
      body: "hi",
      author: "Jane Doe",
    });
    expect(decodePrompted(promptedEvent("b", null, { stop: true }))).toMatchObject({
      kind: "stop",
    });
    expect(decodePrompted(promptedEvent("c", "   "))).toBeNull();
  });

  test("only a question one reply can answer is relayed; select only for 1 to 100 single choices", () => {
    const relayed = classifyInteraction(question() as never, "http://bb/t", []);
    expect(relayed.relay).toBe(true);
    const many = question("m", {
      payload: {
        kind: "user_question",
        questions: [
          {
            id: "a",
            prompt: "A?",
            multiSelect: false,
            allowFreeText: false,
            required: true,
            options: [{ value: "x", label: "X" }],
          },
          {
            id: "b",
            prompt: "B?",
            multiSelect: false,
            allowFreeText: false,
            required: true,
            options: [{ value: "y", label: "Y" }],
          },
        ],
      },
    });
    expect(classifyInteraction(many as never, null, [])).toMatchObject({
      relay: false,
      reason: "several-questions",
    });
    const options = Array.from({ length: 101 }, (_, i) => ({
      value: `v${i}`,
      label: `Option ${i}`,
    }));
    const wide = question("w", {
      payload: {
        kind: "user_question",
        questions: [
          {
            id: "q",
            prompt: "Pick",
            multiSelect: false,
            allowFreeText: false,
            required: true,
            options,
          },
        ],
      },
    });
    const wideOut = classifyInteraction(wide as never, null, []);
    expect(wideOut.relay).toBe(true);
    expect(JSON.parse(wideOut.relay ? wideOut.ask.body : "{}")).not.toHaveProperty("signal");
  });

  test("resolutionFor maps numbers, labels, values and free text, and refuses a row not relayed", () => {
    const spec = JSON.stringify({
      questions: [
        {
          id: "q",
          multiSelect: true,
          allowFreeText: true,
          options: [
            { value: "a", label: "Alpha" },
            { value: "b", label: "Beta" },
          ],
        },
      ],
    });
    expect(resolutionFor({ relay: true, spec }, "1, beta")).toEqual({
      kind: "resolve",
      resolution: { kind: "user_answer", answers: { q: { selected: ["a", "b"] } } },
    });
    expect(resolutionFor({ relay: true, spec }, "something else")).toEqual({
      kind: "resolve",
      resolution: {
        kind: "user_answer",
        answers: { q: { selected: [], freeText: "something else" } },
      },
    });
    expect(() => resolutionFor({ relay: false, spec: null }, "1")).toThrow();
  });
});
