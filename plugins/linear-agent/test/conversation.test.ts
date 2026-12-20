import { isWorking } from "../src/server/session-store.ts";
import { BURST } from "../src/server/rate-gate.ts";
/**
 * Phase 3, the conversation: follow-ups, stop, questions and keepalive, with
 * a fake Linear (agentLinear) and a fake thread source (threadWorld). Each
 * done-means item of BBP-304 has its tests here; the restart tests reload the
 * plugin on the same store mid-step. "Review N" names the BBP-304 review
 * finding a test pins.
 */
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vitest";
import { createActivity } from "../src/server/agent-api.ts";
import { decodePrompted, followUpMarker, questionNotice } from "../src/server/conversation.ts";
import { Linear } from "../src/server/linear.ts";
import { HEARTBEAT_MS, threadMirror } from "../src/server/mirror.ts";
import { linearAgentPlugin } from "../src/server/server.ts";
import { MIGRATIONS, openStore } from "../src/server/store.ts";
import { SECRETS } from "./fixtures.ts";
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
          .find((a) => a.content.body === "Sending your message to bb."),
      (a) => a !== undefined,
    );
    expect(ack!.at - sentAt).toBeLessThan(10_000);
    expect(ack!.content.type).toBe("thought");
    expect(ack!.ephemeral).toBe(true);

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

  test("BBP-369 #1: a follow-up's body and author are redacted as the first prompt is, keeping its marker", async () => {
    const started = await running();
    const token = "ghp_0123456789abcdefghijABCDEFGHIJ";
    const event = JSON.parse(
      promptedEvent("act-secret", `Use ${SECRETS.clientSecret} and ${token} to log in.`),
    ) as { agentActivity: { user: { name: string } } };
    event.agentActivity.user.name = `Jane ${SECRETS.webhookSecret}`;
    await started.deliver(JSON.stringify(event));
    const [send] = await waitFor(
      () => started.world.sends,
      (s) => s.length === 1,
    );
    expect(send!.text).toContain(followUpMarker("act-secret"));
    expect(send!.text).toContain("Follow-up from Jane [redacted] in Linear");
    expect(send!.text).toContain("Use [redacted] and [redacted] to log in.");
    // Stored redacted too: nothing of it is kept in bb's database.
    const row = started.loaded.store.prompt("act-secret")!;
    for (const secret of [SECRETS.clientSecret, SECRETS.webhookSecret, token]) {
      expect(send!.text).not.toContain(secret);
      expect(`${row.body} ${row.author}`).not.toContain(secret);
    }
  });

  test("BBP-369 #1: a follow-up queued before redaction is redacted when it is sent", async () => {
    const world = threadWorld({ spawnDelayMs: 400 });
    const started = await start({ world });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-old", "placeholder"));
    await waitFor(
      () => started.loaded.store.prompt("act-old"),
      (row) => row !== null,
    );
    // As a previous version stored it: verbatim.
    started.loaded.bb.storage
      .database()
      .prepare(`UPDATE session_prompts SET body = ?, author = ? WHERE activity_id = 'act-old'`)
      .run(`Deploy with ${SECRETS.hookdeckApiKey}.`, `Ops ${SECRETS.clientSecret}`);
    const [send] = await waitFor(
      () => world.sends,
      (s) => s.length === 1,
    );
    expect(send!.text).toContain(followUpMarker("act-old"));
    expect(send!.text).toContain("Follow-up from Ops [redacted] in Linear");
    expect(send!.text).toContain("Deploy with [redacted].");
    expect(send!.text).not.toContain(SECRETS.hookdeckApiKey);
    expect(send!.text).not.toContain(SECRETS.clientSecret);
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
        .filter((a) => a.content.body?.toString().startsWith("Sending")),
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
      (bodies) => bodies.includes("Queued until the bb thread starts."),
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
    expect(errors[1]!.content.body).toMatch(/hit an error/);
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

  test("review 2: the acknowledgement goes out while bb holds the send", async () => {
    let release = () => {};
    const world = threadWorld();
    cleanups.push(() => release());
    const started = await running({ world });
    world.holdSends = new Promise<void>((resolve) => (release = resolve));
    const sentAt = Date.now();
    await started.deliver(promptedEvent("act-held", "Also update the docs."));
    const ack = await waitFor(
      () =>
        started.linear
          .of("session-1")
          .find((a) => a.content.body === "Sending your message to bb."),
      (a) => a !== undefined,
    );
    expect(ack!.at - sentAt).toBeLessThan(10_000);
    expect(world.sends).toHaveLength(0);
    release();
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
  });

  test("review 3: a stop that arrives while a send is in flight goes before the follow-ups after it", async () => {
    let release = () => {};
    const world = threadWorld();
    cleanups.push(() => release());
    world.holdSends = new Promise<void>((resolve) => (release = resolve));
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    await started.deliver(createdEvent(Date.now()));
    const at = Date.now();
    // All three wait for the thread, so one inbox step finds them together.
    for (const [i, text] of ["One.", "Two.", "Three."].entries()) {
      await started.deliver(promptedEvent(`act-b${i}`, text, { at: at + i }));
    }
    await waitFor(
      () => started.loaded.store.pendingEvents(10).length,
      (n) => n === 4,
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => world.sendCalls,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-b-stop", null, { stop: true, at: at + 10 }));
    await waitFor(
      () => started.loaded.store.prompt("act-b-stop"),
      (stop) => stop !== null,
    );
    release();
    await waitFor(
      () => world.stops.length,
      (n) => n === 1,
    );
    await sleep(500);
    expect(world.sends.map((s) => s.text.split("\n").at(-1))).toEqual(["One."]);
  });

  test("review 13: a follow-up that waits holds the session's deadline, not the one behind it", async () => {
    const world = threadWorld();
    world.failCalls.set("send", 100);
    const started = await running({ world });
    await started.deliver(promptedEvent("act-h1", "First."));
    await waitFor(
      () => started.loaded.store.prompt("act-h1")?.attempts ?? 0,
      (n) => n >= 1,
    );
    await started.deliver(promptedEvent("act-h2", "Second."));
    await sleep(300);
    const first = started.loaded.store.prompt("act-h1")!;
    expect(first.status).not.toBe("done");
    expect(sessionRow(started).inboxDueAt).toBe(first.dueAt);
  });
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

  test("BBP-369 #2: a stop while the acknowledgement is in flight answers after it, never before", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const linear = agentLinear({ failSession: { "session-1": [{ hold: held }] } });
    const world = threadWorld();
    const started = await start({ world, linear });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => linear.opsNamed("AgentActivityCreate").length,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-stop-held", null, { stop: true }));
    await waitFor(
      () => sessionRow(started)?.state,
      (state) => state === "stopped",
    );
    await sleep(300);
    expect(linear.opsNamed("AgentActivityCreate")).toHaveLength(1);
    release();
    await waitFor(
      () => linear.of("session-1").map((a) => a.content.type),
      (types) => types.includes("response"),
    );
    await sleep(300);
    expect(linear.of("session-1").map((a) => a.content.type)).toEqual(["thought", "response"]);
    expect(world.spawns).toHaveLength(0);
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
      (bodies) => bodies.includes("Sending your message to bb."),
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
    release();
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    await sleep(600);
    expect(started.linear.of("session-1").filter((a) => a.content.type === "error")).toEqual([]);
  });

  test("a stop drops the follow-ups still waiting to go, and says so", async () => {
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
    expect(reply[0]!.content.body).toMatch(/A message sent before the stop was not passed on/);
    expect(started.loaded.store.prompt("act-wait")).toMatchObject({
      status: "done",
      outcome: "dropped",
    });
    world.failCalls.set("send", 0);
    await sleep(500);
    expect(world.sends).toHaveLength(0);
  });

  test("a stop deletes the follow-ups still waiting in bb's queue", async () => {
    const world = threadWorld({ queueSends: true });
    const started = await running({ world });
    await started.deliver(promptedEvent("act-queued", "Production"));
    await waitFor(
      () => world.queued.get("thr_1")?.length ?? 0,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-stop-q", null, { stop: true }));
    const reply = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.body).toMatch(/A message sent before the stop was not passed on/);
    expect(world.queued.get("thr_1")).toEqual([]);
    expect(world.stops).toEqual(["thr_1"]);
  });

  test("a stop that arrives while a follow-up's send is being prepared drops it", async () => {
    let release = () => {};
    const world = threadWorld();
    cleanups.push(() => release());
    const started = await running({ world });
    world.holdLatest = new Promise<void>((resolve) => (release = resolve));
    const reads = world.latestReads;
    await started.deliver(promptedEvent("act-prep", "Prepare me."));
    await waitFor(
      () => world.latestReads,
      (n) => n > reads,
    );
    await started.deliver(promptedEvent("act-prep-stop", null, { stop: true }));
    await waitFor(
      () => started.loaded.store.prompt("act-prep-stop"),
      (stop) => stop !== null,
    );
    release();
    const reply = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.body).toMatch(/A message sent before the stop was not passed on/);
    await sleep(300);
    expect(world.sends).toHaveLength(0);
    expect(world.stops).toEqual(["thr_1"]);
  });

  test("round 2 (#3): a stop reaches bb while a send is still in flight, and stops what the send starts", async () => {
    let release = () => {};
    const world = threadWorld();
    cleanups.push(() => release());
    const started = await running({ world });
    world.holdSends = new Promise<void>((resolve) => (release = resolve));
    await started.deliver(promptedEvent("act-flight", "Long request."));
    await waitFor(
      () => world.sendCalls,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-flight-stop", null, { stop: true }));
    await waitFor(
      () => world.stops.length,
      (n) => n === 1,
    );
    expect(world.sends).toHaveLength(0);
    // bb refuses the second stop once: it is retried, never only logged.
    world.failCalls.set("stop", 1);
    release();
    // The follow-up landed after the stop: what it started is stopped too.
    await waitFor(
      () => world.stops.length,
      (n) => n === 2,
    );
    expect(started.loaded.store.prompt("act-flight")).toMatchObject({ outcome: "stopped" });
  });

  test("round 2 (B3): after a stop that cancelled the spawn, a later follow-up starts the work", async () => {
    const world = threadWorld();
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    const at = Date.now();
    await started.deliver(createdEvent(at));
    await started.deliver(promptedEvent("act-b3-stop", null, { stop: true, at }));
    // Written after the stop, though it arrives with it: it is not dropped.
    await started.deliver(promptedEvent("act-b3-newer", "Start after all.", { at: at + 1_000 }));
    await waitFor(
      () => started.loaded.store.pendingEvents(10).length,
      (n) => n === 3,
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    expect(world.spawns).toHaveLength(1);
    expect(world.sends[0]!.text).toContain("Start after all.");
    // And one more, later.
    await started.deliver(promptedEvent("act-b3-later", "Also this."));
    await waitFor(
      () => world.sends.length,
      (n) => n === 2,
    );
    const replies = started.linear.of("session-1").filter((a) => a.content.type === "response");
    expect(replies.map((a) => a.content.body)).not.toContainEqual(
      expect.stringMatching(/could not pass this on/),
    );
  });

  test("closing (B3): a follow-up 31 minutes after a stop before the spawn still starts the work", async () => {
    const world = threadWorld();
    const clock = { now: Date.now() };
    const started = await start({ world, clock, services: false });
    started.run(["webhook-listener"]);
    const at = clock.now;
    await started.deliver(createdEvent(at));
    await started.deliver(promptedEvent("act-late-stop", null, { stop: true, at }));
    await waitFor(
      () => started.loaded.store.pendingEvents(10).length,
      (n) => n === 2,
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) =>
        r.some((a) =>
          String(a.content.body ?? "").startsWith("Stopped before bb started a thread"),
        ),
    );
    expect(world.spawns).toHaveLength(0);
    // Past the 30-minute horizon from the mention, but the follow-up is new.
    clock.now = at + 31 * 60_000;
    await started.deliver(promptedEvent("act-late-go", "Start now, please.", { at: clock.now }));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    expect(world.spawns).toHaveLength(1);
    expect(world.sends[0]!.text).toContain("Start now, please.");
    expect(sessionRow(started).state).toBe("running");
  });

  test("review 5: a stop whose reply was lost is not repeated on a turn started since", async () => {
    const world = threadWorld();
    world.loseReplies.set("stop", 1);
    const started = await running({ world });
    await started.deliver(promptedEvent("act-lost-stop", null, { stop: true }));
    await waitFor(
      () => started.loaded.store.prompt("act-lost-stop")?.attempts ?? 0,
      (n) => n >= 1,
    );
    // Someone starts a new turn in bb before the retry.
    appendEvent(world, "thr_1", {
      type: "turn/started",
      data: {},
      scope: { kind: "turn", turnId: "t-new" },
    });
    const reloaded = await restart(started);
    await waitFor(
      () => reloaded.store.prompt("act-lost-stop")?.status,
      (s) => s === "done",
    );
    expect(world.stops).toEqual(["thr_1"]);
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
  });

  test("review 6: a follow-up written before a stop is never sent, even when it arrives after", async () => {
    const world = threadWorld();
    const started = await running({ world });
    const at = Date.now();
    await started.deliver(promptedEvent("act-s6", null, { stop: true, at }));
    await waitFor(
      () => world.stops.length,
      (n) => n === 1,
    );
    // Linear redelivers an older follow-up that never reached bb.
    await started.deliver(promptedEvent("act-old", "Old request.", { at: at - 1_000 }));
    await sleep(500);
    expect(world.sends).toHaveLength(0);
    expect(started.loaded.store.prompt("act-old")?.outcome).toBe("dropped");
  });

  test("review 6: a stop older than a follow-up bb already took stops nothing", async () => {
    const world = threadWorld();
    const started = await running({ world });
    const at = Date.now();
    await started.deliver(promptedEvent("act-new", "Newer work.", { at }));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("act-old-stop", null, { stop: true, at: at - 1_000 }));
    const reply = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (r) => r.length === 1,
    );
    expect(reply[0]!.content.body).toMatch(/^Not stopped/);
    expect(world.stops).toHaveLength(0);
  });
});

describe("questions (done-means 3)", () => {
  test("closing (B6): a question's own text never reaches Linear, only the fixed notice and the bb link", async () => {
    const world = threadWorld();
    const started = await running({ world });
    await raise(
      started,
      question("pint_plain", {
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "free_words_q",
              prompt: "Which of these 7 deploy targets, zebra-quartz included, should I use?",
              shortLabel: "zebra-quartz label",
              multiSelect: false,
              allowFreeText: true,
              options: [
                { value: "zebra-quartz", label: "Zebra Quartz", description: "zebra-quartz box" },
              ],
            },
          ],
        },
      }),
    );
    const [ask] = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
      (e) => e.length === 1,
    );
    expect(ask!.content.body).toBe(
      `bb has a question. [Open thread in bb](${sessionRow(started).threadUrl!}) to respond. Replies here start a new message.`,
    );
    expect(JSON.stringify(started.linear.activities)).not.toMatch(
      /zebra|quartz|free_words_q|7 deploy/i,
    );
    expect(JSON.stringify(started.linear.activities)).not.toMatch(/signal/);
  });

  const kinds: Array<[string, Record<string, unknown>, string]> = [
    [
      "a question asking for a credential",
      {
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "npm_token",
              prompt: "Paste your npm token",
              multiSelect: false,
              allowFreeText: true,
              required: true,
            },
          ],
        },
      },
      "a question",
    ],
    [
      "a confirmation that approves (Accept/Decline)",
      {
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "confirm",
              prompt: "Run rm -rf build?",
              multiSelect: false,
              allowFreeText: false,
              required: true,
              options: [
                { value: "accept", label: "Accept" },
                { value: "decline", label: "Decline" },
              ],
            },
          ],
        },
      },
      "a question",
    ],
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
      "a permission request",
    ],
    [
      "a plugin form (secret or sudo)",
      {
        origin: { kind: "plugin", pluginId: "secrets", rendererId: "r" },
        payload: { kind: "plugin", title: "Enter GITHUB_TOKEN", data: {} },
      },
      "a form",
    ],
    [
      "an interaction of an unknown kind",
      {
        payload: {
          kind: "mcp/elicitation",
          title: "Sign in",
          data: { url: "https://auth.example.com" },
        },
      },
      "a request",
    ],
  ];

  test.each(kinds)(
    "%s posts one elicitation that names only its kind and links bb, and a reply never answers it",
    async (_name, overrides, kind) => {
      const world = threadWorld();
      const started = await running({ world });
      await raise(started, question("pint_q", overrides as never));
      const [ask] = await waitFor(
        () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
        (e) => e.length === 1,
      );
      expect(ask!.content.body).toContain(`bb has ${kind}`);
      expect(ask!.content.body).toContain(sessionRow(started).threadUrl!);
      expect(JSON.stringify(started.linear.activities)).not.toMatch(
        /sk-live-secret|GITHUB_TOKEN|npm token|auth\.example\.com|rm -rf|Deploy target|Staging|signal/,
      );
      // The reply goes to the thread as a message; nothing resolves the question.
      await started.deliver(promptedEvent("act-try", "hunter2"));
      await waitFor(
        () => world.sends.length,
        (n) => n === 1,
      );
      expect("resolve" in (threadSdk(world).threads.interactions as object)).toBe(false);
      await raise(started, question("pint_q", overrides as never));
      await sleep(300);
      expect(
        started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
      ).toHaveLength(1);
    },
  );

  test("a question pending while bb was away is found at start and posted", async () => {
    const world = threadWorld();
    const started = await running({ world });
    world.interactions.set("thr_1", [question("pint_away")]);
    await restart(started);
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
      (e) => e.length === 1,
    );
  });

  test("review 16: an open question costs no interactions read per thread update", async () => {
    const world = threadWorld();
    const started = await running({ world });
    await raise(started, question("pint_poll"));
    await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "elicitation"),
      (e) => e.length === 1,
    );
    const lists = world.interactionLists;
    for (let seq = 1; seq <= 5; seq += 1) {
      appendEvent(world, "thr_1", {
        type: "item/completed",
        data: {
          item: { type: "commandExecution", id: `c${seq}`, command: "ls", status: "completed" },
        },
        scope: { kind: "turn", turnId: "t1" },
      });
      await started.loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: thread(),
        sequence: seq,
      } as never);
      await sleep(50);
    }
    await waitFor(
      () => sessionRow(started).cursorSeq,
      (seq) => seq >= 5,
    );
    expect(world.interactionLists).toBe(lists);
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
      () => {
        throw new Error("not a stop");
      },
    );
    started.loaded.store.patchPrompt("act-lost", { status: "sending" }, Date.now());
    await restart(started);
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    await sleep(300);
    expect(world.sends).toHaveLength(1);
  });

  test("review 9: a restart finds a follow-up bb moved from its queue to the thread between reads", async () => {
    const world = threadWorld({ queueSends: true });
    world.loseReplies.set("send", 1);
    const started = await running({ world });
    await started.deliver(promptedEvent("act-q", "Queue me."));
    await waitFor(
      () => started.loaded.store.prompt("act-q")?.attempts ?? 0,
      (n) => n >= 1,
    );
    // bb starts the queued message right after the plugin read the thread's requests.
    world.onRequestsRead = () => {
      const [queued] = world.queued.get("thr_1") ?? [];
      if (queued === undefined) return;
      world.queued.set("thr_1", []);
      appendEvent(world, "thr_1", {
        type: "client/turn/requested",
        data: { input: queued.content },
        scope: { kind: "thread" },
      });
    };
    const reloaded = await restart(started);
    await waitFor(
      () => reloaded.store.prompt("act-q")?.status,
      (s) => s === "done",
    );
    expect(world.sends).toHaveLength(1);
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
    x.mirror.recordQuestion(x.row(), question("i1") as never);
    x.world.interactions.set("th", [question("i1", { threadId: "th" })]);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s").map((a) => a.content.type)).toEqual(["elicitation"]);
    x.advance(HEARTBEAT_MS * 2);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s")).toHaveLength(1);
    // A follow-up's thought after the question does not make a heartbeat right: bb still asks.
    x.store.recordActivity("s", "thought", Date.now());
    x.advance(HEARTBEAT_MS * 2);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s")).toHaveLength(1);
    x.world.interactions.set("th", []);
    x.store.recordActivity("s", "action", Date.now());
    x.store.patchSession("s", { stopAt: Date.now() }, Date.now());
    x.advance(HEARTBEAT_MS * 2);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s")).toHaveLength(1);
  });

  test("round 2 (B5): answered in bb, a quiet resumed turn gets its heartbeat", async () => {
    const x = await lanes();
    x.world.events.set("th", [
      { seq: 1, type: "turn/started", data: {}, scope: { kind: "turn", turnId: "t" } },
    ]);
    await x.run(x.mirror.step(x.row()));
    x.mirror.recordQuestion(x.row(), question("i2") as never);
    await x.run(x.mirror.step(x.row()));
    expect(x.row().lastActivityType).toBe("elicitation");
    // Someone answers in bb; the turn goes on without a word.
    x.world.interactions.set("th", []);
    x.advance(HEARTBEAT_MS);
    await x.run(x.mirror.step(x.row()));
    expect(x.linear.of("s").map((a) => a.content.type)).toEqual(["elicitation", "thought"]);
  });

  test("review 17: a heartbeat never spends the tokens kept for acknowledgements and finals", async () => {
    const x = await lanes();
    x.world.events.set("th", [
      { seq: 1, type: "turn/started", data: {}, scope: { kind: "turn", turnId: "t" } },
    ]);
    await x.run(x.mirror.step(x.row()));
    x.advance(HEARTBEAT_MS);
    const streamed = await x.run(
      Effect.gen(function* () {
        // Streamed steps of other sessions spend the bucket down to its reserve.
        let posted = 0;
        for (let i = 0; i < BURST; i += 1) {
          const step = yield* createActivity(
            "org-1",
            { sessionId: "other", key: `step-${i}`, content: { type: "thought", body: "…" } },
            { stream: true },
          ).pipe(Effect.result);
          if (step._tag === "Success") posted += 1;
        }
        yield* x.mirror.step(x.row());
        return posted;
      }),
    );
    expect(streamed).toBeGreaterThan(0);
    expect(x.linear.of("s")).toHaveLength(0);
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

  test("closing (B6): every interaction gets the fixed notice; no URL names the thread", () => {
    const body = (payload: unknown, url: string | null = "http://bb/t") =>
      (
        JSON.parse(questionNotice({ id: "q", threadId: "thr_9", payload } as never, url).body) as {
          body: string;
        }
      ).body;
    const plain = (prompt: string) => ({
      kind: "user_question",
      questions: [{ id: "q1", prompt, multiSelect: false, allowFreeText: true }],
    });
    expect(body(plain("Which branch should I base this on?"))).toBe(
      "bb has a question. [Open thread in bb](http://bb/t) to respond. Replies here start a new message.",
    );
    expect(body(plain("Which branch?"), null)).toContain("Open the bb thread thr_9");
    for (const payload of [
      plain("Paste your npm token"),
      { kind: "approval", subject: { kind: "command", command: "rm -rf build" } },
      { kind: "plugin", title: "Which branch?" },
    ]) {
      const text = body(payload);
      expect(text).toMatch(/^bb has /);
      expect(text).not.toMatch(/Paste|npm|rm -rf|Which branch/);
    }
  });
});

describe("BBP-369 review: opening thoughts never follow a stop's answer", () => {
  test("review 1: a stop while the routing thought is on the wire answers after it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const agent = agentLinear();
    let routeOnWire = false;
    const fetch: typeof agent.fetch = async (input, init) => {
      if (typeof init?.body === "string" && init.body.includes("Working in")) {
        routeOnWire = true;
        await held;
      }
      return agent.fetch(input, init);
    };
    const linear = { ...agent, fetch };
    const world = threadWorld();
    const started = await start({ world, linear });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => routeOnWire,
      (on) => on,
    );
    await started.deliver(promptedEvent("act-stop-route", null, { stop: true }));
    await waitFor(
      () => sessionRow(started)?.state,
      (state) => state === "stopped",
    );
    await sleep(300);
    expect(agent.of("session-1").map((a) => a.content.type)).toEqual(["thought"]);
    release();
    await waitFor(
      () => agent.of("session-1").map((a) => a.content.type),
      (types) => types.includes("response"),
    );
    await sleep(300);
    expect(agent.of("session-1").map((a) => a.content.type)).toEqual([
      "thought",
      "thought",
      "response",
    ]);
    expect(world.spawns).toHaveLength(0);
  });

  test("review 1: a routing thought not yet sent when a stop answers is dropped", async () => {
    let release!: () => void;
    const world = threadWorld({ holdProjectGet: new Promise<void>((r) => (release = r)) });
    const started = await start({ world });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => started.linear.of("session-1").length,
      (n) => n === 1,
    );
    await sleep(200);
    await started.deliver(promptedEvent("act-stop-slow", null, { stop: true }));
    await waitFor(
      () => started.linear.of("session-1").map((a) => a.content.type),
      (types) => types.includes("response"),
    );
    release();
    await sleep(500);
    expect(started.linear.of("session-1").map((a) => a.content.type)).toEqual([
      "thought",
      "response",
    ]);
    expect(world.spawns).toHaveLength(0);
  });

  test("review 2: a follow-up after a stop answered before the first acknowledgement starts the work without one", async () => {
    const world = threadWorld();
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    await started.deliver(createdEvent(Date.now()));
    await started.deliver(promptedEvent("act-stop-early", null, { stop: true }));
    await waitFor(
      () => started.loaded.store.pendingEvents(10).length,
      (n) => n === 2,
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => started.linear.of("session-1").map((a) => a.content.type),
      (types) => types.includes("response"),
    );
    await started.deliver(promptedEvent("act-go", "Start after all.", { at: Date.now() + 1 }));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    await sleep(300);
    const bodies = started.linear.of("session-1").map((a) => String(a.content.body ?? ""));
    // Neither opening thought follows the stop's answer, though the work starts.
    expect(
      bodies.filter(
        (body) => body.startsWith("Starting a bb thread") || body.startsWith("Working in"),
      ),
    ).toEqual([]);
    expect(world.spawns).toHaveLength(1);
  });

  test("review r3: after an upgrade, a follow-up to a stop answered before the first acknowledgement starts the work without one", async () => {
    // Before the upgrade: the stop is answered and the session ends stopped.
    const world = threadWorld();
    const linear = agentLinear();
    const before = await startPlugin({ world, linear, services: false });
    before.run(["webhook-listener"]);
    await before.deliver(createdEvent(Date.now()));
    await before.deliver(promptedEvent("act-stop-early", null, { stop: true }));
    await waitFor(
      () => before.loaded.store.pendingEvents(10).length,
      (n) => n === 2,
    );
    before.run(sessionServices(before.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => linear.of("session-1").map((a) => a.content.type),
      (types) => types.includes("response"),
    );
    await waitFor(
      () => before.loaded.store.session("session-1"),
      (row) => row?.state === "stopped" && row.lastActivityType === "response" && !row.finalKey,
    );
    const old = before.loaded.bb.storage.database();
    const tables = ["webhook_events", "agent_sessions", "session_prompts", "session_replies"];
    const rows = new Map(tables.map((t) => [t, old.prepare(`SELECT * FROM ${t}`).all()]));
    await before.stop();
    // The upgrade: the same rows in a database at main's schema, then this build's migrations.
    const mainStatements = MIGRATIONS.slice(
      0,
      MIGRATIONS.findIndex((s) => s.includes("opening_ended_at")),
    );
    expect(mainStatements).toHaveLength(47);
    const started = await start({
      world,
      linear,
      beforeLoad: (bb) => {
        const db = bb.storage.database();
        bb.storage.migrate(db, mainStatements);
        for (const [table, list] of rows) {
          const have = new Set(
            (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
              (c) => c.name,
            ),
          );
          for (const row of list as Array<Record<string, unknown>>) {
            const names = Object.keys(row).filter((name) => have.has(name));
            db.prepare(
              `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
            ).run(...names.map((name) => row[name]));
          }
        }
      },
    });
    expect(started.loaded.store.session("session-1")?.openingEndedAt).not.toBeNull();
    const answered = linear.of("session-1").length;
    await started.deliver(promptedEvent("act-go", "Start after all.", { at: Date.now() + 1 }));
    await waitFor(
      () => world.sends.length,
      (n) => n === 1,
    );
    await sleep(300);
    const after = linear
      .of("session-1")
      .slice(answered)
      .map((a) => String(a.content.body ?? ""));
    expect(
      after.filter(
        (body) => body.startsWith("Starting a bb thread") || body.startsWith("Working in"),
      ),
    ).toEqual([]);
    expect(world.spawns).toHaveLength(1);
  });

  test("review r2 4: a stop during the acknowledgement's 503 back-off still gets its response", async () => {
    const world = threadWorld();
    const started = await start({
      world,
      linear: agentLinear({ failSession: { "session-1": [{ status: 503 }] } }),
    });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => sessionRow(started)?.ackAttempts,
      (n) => n === 1,
    );
    await started.deliver(promptedEvent("stop-backoff", null, { stop: true }));
    await waitFor(
      () => sessionRow(started)?.state,
      (state) => state === "stopped",
    );
    await sleep(2_200);
    expect(sessionRow(started)?.ackDueAt).toBeNull();
    const types = started.linear.of("session-1").map((a) => a.content.type);
    expect(types).toContain("response");
    expect(types.at(-1)).toBe("response");
  });
});

test.each([true, false])(
  "self delegation closes once even across restart (API failure %s)",
  async (fail) => {
    const linear = agentLinear(fail ? { failSession: { "session-1": [{ status: 503 }] } } : {});
    const started = await start({ linear });
    const event = JSON.parse(createdEvent(Date.now()));
    Object.assign(event.agentSession, { creatorId: event.appUserId, commentId: null });
    await started.deliver(promptedEvent("early", "Before creation"));
    expect((await started.deliver(JSON.stringify(event))).status).toBe(200);
    await waitFor(
      () => linear.opsNamed("AgentActivityCreate").length,
      (n) => n === 1,
    );
    expect(linear.opsNamed("AgentActivityCreate")[0]?.variables.input).toMatchObject({
      content: { type: "response", body: "Tracked in bb." },
    });
    for (const [id, payload] of [
      ["retry", JSON.stringify(event)],
      ["stop", promptedEvent("stop", null, { stop: true })],
      ["later", promptedEvent("later", "hello")],
    ] as const) {
      started.loaded.store.appendEvent({
        deliveryId: id,
        bodySha256: id,
        type: event.type,
        action: JSON.parse(payload).action,
        organizationId: "org-1",
        agentSessionId: "session-1",
        webhookTimestamp: Date.now(),
        receivedAt: Date.now(),
        payload,
        hookdeckEventId: null,
        hookdeckAttempt: null,
      });
    }
    const { store } = await restart(started);
    expect(store.ignoredSelf("org-1", "session-1")).toBe(true);
    await waitFor(
      () => store.pendingEvents(5),
      (rows) => !rows.length,
    );
    for (const id of ["early", "stop", "later"]) expect(store.prompt(id)).toBeNull();
    expect(store.session("session-1")).toBeNull();
    expect(started.world.spawns).toHaveLength(0);
    expect(linear.opsNamed("AgentActivityCreate")).toHaveLength(1);
  },
);

test("a delayed mirror promotes each turn's own temporary note across reload", async () => {
  const started = await running();
  const { world, linear, loaded } = started;
  await waitFor(
    () => sessionRow(started),
    (s) => s.pumpDoneGen === s.pumpGen,
  );
  // No event notification until both turns have completed. The tools see
  // the latest event while the mirror is still at the previous cursor.
  for (const body of ["First result", "Second result"]) {
    appendEvent(world, "thr_1", { type: "turn/started", data: {} });
    appendEvent(world, "thr_1", { type: "item/started", data: {} });
    const posted = await loaded.harness.behavior.callAgentTool(
      "linear_comment",
      { body: body + "\n::source-control" },
      { threadId: "thr_1", projectId: "proj_eng" },
    );
    expect(posted).toMatch(/^Posted into the Linear session/);
    appendEvent(world, "thr_1", { type: "turn/completed", data: { status: "completed" } });
  }
  expect(loaded.store.turnNote("session-1", 1, 3)).toBe("First result");
  expect(loaded.store.turnNote("session-1", 4, 6)).toBe("Second result");
  expect(sessionRow(started).cursorSeq).toBe(0);
  const { store } = await restart(started);
  const row = await waitFor(
    () => store.session("session-1")!,
    (s) => s.cursorSeq === 6 && s.finalKey === null,
  );
  expect(row.lastActivityType).toBe("response");
  expect(isWorking(row)).toBe(false);
  expect(store.turnNote("session-1", 0, 7)).toBeNull();
  const replies = linear.of("session-1").filter((a) => a.content.type === "response");
  expect(replies.map((a) => a.content.body)).toEqual(["First result", "Second result"]);
  expect(
    linear.of("session-1").filter((a) => a.content.type === "thought" && !a.ephemeral),
  ).toEqual([]);
});

test.each([
  { last: null, seq: 1, expected: "Build passed" },
  { last: "Final report", seq: 4, expected: "Final report" },
  { last: "::source-control", seq: null, expected: "Build passed" },
])(
  "orders a note and messages after a full page and reload (last: $last)",
  async ({ last, seq, expected }) => {
    const started = await running();
    const { world, loaded, linear } = started;
    await waitFor(
      () => sessionRow(started),
      (s) => s.pumpDoneGen === s.pumpGen,
    );
    const message = (text: string) =>
      appendEvent(world, "thr_1", {
        type: "item/completed",
        data: { item: { type: "agentMessage", text } },
      });
    const filler = () => appendEvent(world, "thr_1", { type: "item/started", data: {} });
    message("Checking the build");
    filler();
    expect(filler()).toBe(3);
    const posted = await loaded.harness.behavior.callAgentTool(
      "linear_comment",
      { body: "Build passed" },
      { threadId: "thr_1", projectId: "proj_eng" },
    );
    expect(posted).toMatch(/^Posted into the Linear session/);
    const lastSeq = last ? message(last) : 3;
    for (let i = lastSeq; i < 100; i++) filler();
    await loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 100,
    });
    const pending = await waitFor(
      () => sessionRow(started),
      (s) => s.cursorSeq === 100 && s.pumpDoneGen === s.pumpGen,
    );
    expect(pending.turnMessageSeq).toBe(seq);
    expect(pending.turnMessage).toBe(
      last === null ? "Checking the build" : seq === null ? null : last,
    );
    expect(loaded.store.turnNote("session-1", 3, 4)).toBe("Build passed");
    appendEvent(world, "thr_1", { type: "turn/completed", data: { status: "completed" } });
    const { store } = await restart(started);
    const done = await waitFor(
      () => store.session("session-1")!,
      (s) => s.cursorSeq === 101 && s.finalKey === null,
    );
    expect(done.turnMessageSeq).toBeNull();
    expect(store.turnNote("session-1", 0, 102)).toBeNull();
    expect(isWorking(done)).toBe(false);
    expect(
      linear
        .of("session-1")
        .filter((a) => a.content.type === "response")
        .map((a) => a.content.body),
    ).toEqual([expected]);
  },
);
