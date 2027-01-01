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
import { describe, expect, test } from "vite-plus/test";
import { createActivity } from "../src/server/agent-api.ts";
import { HEARTBEAT_MS } from "../src/server/mirror.ts";
import { MIGRATIONS } from "../src/server/store.ts";
import {
  agentLinear,
  appendEvent,
  createdEvent,
  type LinearScript,
  promptedEvent,
  sessionServices,
  sleep,
  type Started,
  startPlugin,
  threadWorld,
  useSessionHarness,
  waitFor,
} from "./session-fixtures.ts";

const { start, restart, lanes: sessionLanes } = useSessionHarness();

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
});

describe("stop (done-means 2)", () => {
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
});

/** One running session `s` on thread `th`, its mirror stepped by hand on a clock tests move. */
async function lanes(script: LinearScript = {}) {
  const x = await sessionLanes(script);
  return { ...x, mirror: x.mirror() };
}

describe("keepalive (done-means 4)", () => {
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

describe("BBP-369 review: opening thoughts never follow a stop's answer", () => {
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
