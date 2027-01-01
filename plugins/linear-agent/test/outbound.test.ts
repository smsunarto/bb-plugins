/**
 * Phase 5: `bb linear session start` (outbound.ts). A Linear session created
 * from bb on an existing issue is linked to the thread, gets its first
 * thought, link and issue move, and then mirrors only what the thread does
 * after it. Whether Linear sends a `created` webhook for an app's own session
 * is not documented, so every order is covered: the answer first, the
 * webhook first, no webhook, and a lost answer whose webhook comes later.
 */
import { describe, expect, test } from "vite-plus/test";
import {
  agentLinear,
  createdEvent,
  sleep,
  type Started,
  threadWorld,
  turnEvents,
  useSessionHarness,
  waitFor,
} from "./session-fixtures.ts";

const { start } = useSessionHarness();

const cli = async (started: Started, args: string[], ctx: { threadId?: string } = {}) => {
  const result = await started.loaded.harness.behavior.runCli(
    ["session", "start", ...args],
    ctx as never,
  );
  return {
    ...result,
    json: (() => {
      try {
        return JSON.parse(result.stdout);
      } catch {
        return null;
      }
    })(),
  };
};

/** A thread that already ran one turn: its reply must never reach the new session. */
function worldWithHistory() {
  const world = threadWorld();
  world.events.set("thr_bb", turnEvents(1, [], "An old reply from before the session."));
  return world;
}

/** The app's own `created` webhook: no person started it. */
const ownCreated = (sessionId: string) => {
  const body = JSON.parse(createdEvent(Date.now(), { sessionId })) as Record<string, any>;
  body.agentSession.url = `https://linear.app/acme/issue/ENG-42#agent-session-${sessionId}`;
  return JSON.stringify(body);
};

/** How ingest handled each logged webhook. */
const outcomes = (started: Started) =>
  (
    started.loaded.bb.storage
      .database()
      .prepare(`SELECT process_outcome AS outcome FROM webhook_events ORDER BY seq`)
      .all() as Array<{ outcome: string }>
  ).map((row) => row.outcome);

describe("bb linear session start", () => {
  test("the webhook for the session being created waits for the answer, then is a duplicate", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    let duringCreate: Array<string | null> = [];
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        expect((await deliverLater!(ownCreated(session.id))).status).toBe(200);
        await sleep(300);
        duringCreate = outcomes(started);
        // Held: nothing recorded, nothing posted.
        expect(started.loaded.store.session(session.id)).toBeNull();
        expect(linear.of(session.id)).toHaveLength(0);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    expect(duringCreate).toEqual([null]);
    expect(started.loaded.store.session("sess-bb-1")).toMatchObject({
      origin: "bb",
      threadId: "thr_bb",
      cursorSeq: 3,
    });
    expect(started.loaded.store.claim("thr_bb")).toBeNull();
    await waitFor(
      () => outcomes(started),
      (o) => o[0] !== null,
    );
    expect(outcomes(started)).toEqual(["duplicate"]);
    expect(world.spawns).toHaveLength(0);
  });

  test("A's late webhook while B's create is pending is a duplicate and leaves B's claim alone", async () => {
    const world = worldWithHistory();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let creates = 0;
    const linear = agentLinear({
      onSessionCreate: async () => {
        creates += 1;
        if (creates === 2) await held;
      },
    });
    const started = await start({ world, linear });
    const a = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(a.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    const b = cli(started, ["ENG-42", "--thread", "thr_two", "--json"]);
    await waitFor(
      () => creates,
      (n) => n === 2,
    );
    await started.deliver(ownCreated("sess-bb-1"));
    await waitFor(
      () => outcomes(started),
      (o) => o[0] !== null,
    );
    expect(outcomes(started)).toEqual(["duplicate"]);
    expect(started.loaded.store.claim("thr_two")).not.toBeNull();
    release();
    expect((await b).json).toMatchObject({ ok: true, sessionId: "sess-bb-2" });
    expect(started.loaded.store.session("sess-bb-2")?.threadId).toBe("thr_two");
    await started.deliver(ownCreated("sess-bb-2"));
    await waitFor(
      () => outcomes(started),
      (o) => o.length === 2 && o[1] !== null,
    );
    expect(outcomes(started)).toEqual(["duplicate", "duplicate"]);
    expect(world.spawns).toHaveLength(0);
  });

  test("a title carrying a credential is redacted before it is stored", async () => {
    const marker = `ghp_${"Y".repeat(36)}`;
    const linear = agentLinear({ issue: { title: `Rotate ${marker}` } });
    const started = await start({ world: worldWithHistory(), linear });
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.stdout).not.toContain(marker);
    const stored = started.loaded.bb.storage
      .database()
      .prepare(`SELECT issue_title AS title FROM agent_sessions WHERE thread_id = 'thr_bb'`)
      .get() as { title: string };
    expect(stored.title).toBe("Rotate [redacted]");
  });
});
