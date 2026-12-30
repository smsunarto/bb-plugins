/**
 * bb delegating an issue to itself (BBP-268): the session Linear then creates
 * names no creator, and its webhook may arrive long after. These tests write
 * through the data RPC and deliver signed webhooks, so each event keeps the
 * times Linear gave it while bb's clock moves on.
 */
import { describe, expect, test, vi } from "vite-plus/test";
import { sign } from "./fixtures.ts";
import {
  agentLinear,
  createdEvent,
  sleep,
  type Started,
  status,
  useSessionHarness,
  waitFor,
} from "./session-fixtures.ts";
import { DELEGATION_RETENTION_MS, DELEGATION_SLACK_MS } from "../src/server/store.ts";
import { MAX_AGE_MS } from "../src/server/webhook.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const org = "org-1";
const teamId = crypto.randomUUID();
const appUserId = crypto.randomUUID();
const stamp = "2026-01-01T00:00:00Z";
const caller = { experimental_caller: { kind: "plugin", pluginId: "consumer" } } as const;

const { start, restart } = useSessionHarness();

type Write = "create" | "update";
/** Linear's answer to one write: done, `success: false`, none, or a 429. */
type Answer = "ok" | "refused" | "lost" | "rate limited";

async function workspace(answers: Answer[] = [], services = true) {
  const issueId = crypto.randomUUID();
  const clock = { now: Date.now() };
  const linear = agentLinear({ issue: { id: issueId } });
  /** Runs while Linear handles a write, before it answers. */
  const during: { write?: () => void; answer?: () => void } = {};
  /** Linear's clock minus bb's. */
  const skew = { ms: 0 };
  const original = linear.fetch;
  linear.fetch = async (url, init) => {
    const body = String(init?.body);
    if (body.includes("DataRead")) {
      const issue = { id: issueId, team: { id: teamId } };
      return Response.json({ data: { organization: { id: org }, team: { id: teamId }, issue } });
    }
    if (!body.includes("DataWrite")) return original(url, init);
    during.write?.();
    const updatedAt = new Date(clock.now + skew.ms).toISOString();
    during.answer?.();
    const answer = answers.shift() ?? "ok";
    if (answer === "lost") throw new Error("connection lost");
    if (answer === "rate limited") return new Response(null, { status: 429 });
    if (answer === "refused") return Response.json({ data: { result: { success: false } } });
    const value = {
      id: issueId,
      team: { id: teamId },
      identifier: "ENG-42",
      number: 42,
      title: "Fix login redirect",
      description: null,
      priority: 0,
      state: { id: teamId, name: "Backlog", type: "backlog", color: "red", position: 1 },
      parent: null,
      delegate: { id: appUserId },
      labelIds: [],
      dueDate: null,
      sortOrder: 0,
      subIssueSortOrder: null,
      startedAt: null,
      completedAt: null,
      canceledAt: null,
      archivedAt: null,
      trashed: null,
      createdAt: stamp,
      updatedAt,
      url: "https://linear.app/acme/issue/ENG-42",
    };
    return Response.json({ data: { result: { success: true, value } } });
  };
  const started = await start({ linear, clock, services });
  const { store, harness } = started.loaded;
  store.putInstallation({ ...store.installation(org)!, appUserId }, clock.now);

  const delegate = (mode: Write = "create") =>
    mode === "create"
      ? harness.behavior.callRpc(
          "dataIssueCreate",
          {
            organizationId: org,
            teamId,
            id: issueId,
            fields: { title: "t", delegateId: appUserId },
          },
          caller,
        )
      : harness.behavior.callRpc(
          "dataIssueUpdate",
          { organizationId: org, teamId, issueId, fields: { delegateId: appUserId } },
          caller,
        );
  /** The `created` event of a session Linear makes now; `sentAt` when it was sent later. */
  const event = (
    sessionId: string,
    options: { creatorId?: string; issueId?: string; sentAt?: number } = {},
  ) => {
    const body = JSON.parse(createdEvent(clock.now + skew.ms, { sessionId }));
    const on = options.issueId ?? issueId;
    body.appUserId = appUserId;
    body.webhookTimestamp = options.sentAt ?? clock.now + skew.ms;
    Object.assign(body.agentSession, { creatorId: options.creatorId ?? null, issueId: on });
    body.agentSession.issue.id = on;
    return JSON.stringify(body);
  };
  return { started, linear, clock, skew, during, issueId, delegate, event };
}

type Loaded = Pick<Started["loaded"], "store" | "harness" | "bb">;

/** Delivers to the running listener of `loaded` and returns what ingest did with the event. */
async function deliver({ harness, bb }: Loaded, body: string) {
  const { listener } = await waitFor(
    () => status(harness),
    (s) => s.listener.state === "listening",
  );
  const port = listener.state === "listening" ? listener.port : 0;
  const delivery = crypto.randomUUID();
  const response = await fetch(`http://127.0.0.1:${port}/linear/webhook`, {
    method: "POST",
    headers: { "linear-signature": sign(body), "linear-delivery": delivery },
    body,
  });
  expect(response.status).toBe(200);
  return waitFor(
    () =>
      bb.storage
        .database()
        .prepare("SELECT process_outcome FROM webhook_events WHERE delivery_id = ?")
        .pluck()
        .get(delivery) as string | null,
    (outcome) => outcome !== null,
  );
}

describe("a late event of bb's own delegation", () => {
  test.each([
    { mode: "create", late: 16 * MINUTE, reload: false },
    { mode: "create", late: 4 * HOUR, reload: false },
    { mode: "create", late: 16 * MINUTE, reload: true },
    { mode: "update", late: 16 * MINUTE, reload: false },
    { mode: "update", late: 4 * HOUR, reload: true },
  ] as const)("starts nothing: $mode, $late ms late, reload $reload", async (row) => {
    const { started, linear, clock, delegate, event } = await workspace();
    expect(await delegate(row.mode)).toMatchObject({ ok: true });
    clock.now += 2_000;
    const body = event("own");
    clock.now += row.late;
    const loaded = row.reload ? await restart(started, { now: () => clock.now }) : started.loaded;
    expect(await deliver(loaded, body)).toBe("ignored-self");
    await sleep(300);
    expect(loaded.store.session("own")).toBeNull();
    expect(started.world.spawns).toHaveLength(0);
    // The session is closed in Linear, as for an event on time, and gets no error.
    expect(linear.of("own").map((a) => a.content)).toEqual([
      { type: "response", body: "Tracked in bb." },
    ]);
  });

  test("starts nothing when Linear sends it again with a newer send time", async () => {
    const { started, clock, delegate, event } = await workspace();
    await delegate();
    const body = event("own", { sentAt: clock.now + 7 * HOUR });
    clock.now += 7 * HOUR;
    expect(await deliver(started.loaded, body)).toBe("ignored-self");
    expect(started.loaded.store.session("own")).toBeNull();
  });

  // Linear writes at once and answers after `took`; the session comes with the answer.
  test.each([
    { answer: "ok", took: 2 * MINUTE },
    { answer: "ok", took: 8 * MINUTE },
    { answer: "lost", took: 8 * MINUTE },
    { answer: "rate limited", took: 8 * MINUTE },
  ] as const)("starts nothing when the write took $took ms, answer $answer", async (row) => {
    const { started, clock, during, delegate, event } = await workspace([row.answer]);
    during.answer = () => {
      clock.now += row.took;
    };
    await delegate();
    const body = event("own");
    clock.now += 16 * MINUTE;
    expect(await deliver(started.loaded, body)).toBe("ignored-self");
  });

  test.each(["createdAt", "issue"])("starts nothing when the event names no %s", async (field) => {
    const { started, clock, delegate, event } = await workspace();
    await delegate();
    const body = JSON.parse(event("own"));
    delete body.agentSession[field];
    clock.now += 16 * MINUTE;
    expect(await deliver(started.loaded, JSON.stringify(body))).toBe("ignored-self");
  });

  test.each([
    { skewed: -3 * MINUTE, late: 0, answer: "ok" },
    { skewed: -3 * MINUTE, late: 16 * MINUTE, answer: "ok" },
    { skewed: 3 * MINUTE, late: 16 * MINUTE, answer: "ok" },
    { skewed: -5 * MINUTE, late: 16 * MINUTE, answer: "ok" },
    { skewed: 5 * MINUTE, late: 16 * MINUTE, answer: "ok" },
    { skewed: -3 * MINUTE, late: 0, answer: "lost" },
    { skewed: -3 * MINUTE, late: 16 * MINUTE, answer: "lost" },
    { skewed: 3 * MINUTE, late: 16 * MINUTE, answer: "lost" },
  ] as const)(
    "starts nothing with Linear's clock $skewed ms off, $late ms late, answer $answer",
    async ({ skewed, late, answer }) => {
      const { started, clock, skew, during, delegate, event } = await workspace([answer]);
      skew.ms = skewed;
      // Linear writes, and its answer takes a while to reach bb.
      let body = "";
      during.write = () => {
        body = event("own");
      };
      during.answer = () => {
        clock.now += 500;
      };
      await delegate("update");
      clock.now += late;
      expect(await deliver(started.loaded, body)).toBe("ignored-self");
      expect(started.loaded.store.session("own")).toBeNull();
    },
  );
});

describe("work someone else asks for still starts", () => {
  test("after bb's write was refused", async () => {
    const { started, clock, delegate, event } = await workspace(["refused"]);
    expect(await delegate("update")).toMatchObject({ ok: false, code: "rejected" });
    const body = event("theirs");
    clock.now += 16 * MINUTE;
    expect(await deliver(started.loaded, body)).toBe("recorded");
    await waitFor(
      () => started.world.spawns.length,
      (n) => n === 1,
    );
  });

  test.each([
    { answer: "refused", within: "recorded" },
    { answer: "lost", within: "ignored-self" },
    { answer: "rate limited", within: "ignored-self" },
  ] as const)(
    "an automation's request after bb's write was $answer: 5 minutes later $within, 7 minutes recorded",
    async ({ answer, within }) => {
      const { started, clock, delegate, event } = await workspace([answer]);
      await delegate("update");
      clock.now += 5 * MINUTE;
      const five = event("five");
      clock.now += 2 * MINUTE;
      const seven = event("seven");
      expect(await deliver(started.loaded, five)).toBe(within);
      expect(await deliver(started.loaded, seven)).toBe("recorded");
    },
  );

  test("a person's request, during bb's write or hours later", async () => {
    const { started, clock, delegate, event } = await workspace();
    await delegate();
    const during = event("person-during", { creatorId: "user-7" });
    clock.now += 16 * MINUTE;
    expect(await deliver(started.loaded, during)).toBe("recorded");
    clock.now += 4 * HOUR;
    const later = event("person-later", { creatorId: "user-7" });
    expect(await deliver(started.loaded, later)).toBe("recorded");
    await waitFor(
      () => started.world.spawns.length,
      (n) => n === 2,
    );
  });

  test("an automation's request on an issue bb never delegated", async () => {
    const { started, delegate, event } = await workspace();
    await delegate();
    const body = event("automation", { issueId: crypto.randomUUID() });
    expect(await deliver(started.loaded, body)).toBe("recorded");
  });

  test("an automation's request before or after bb's own on the same issue", async () => {
    const { started, clock, delegate, event } = await workspace();
    const before = event("before");
    clock.now += DELEGATION_SLACK_MS + 1;
    await delegate("update");
    const own = event("own");
    clock.now += DELEGATION_SLACK_MS;
    const after = event("after");
    expect(await deliver(started.loaded, before)).toBe("recorded");
    expect(await deliver(started.loaded, own)).toBe("ignored-self");
    expect(await deliver(started.loaded, after)).toBe("recorded");
    await waitFor(
      () => started.world.spawns.length,
      (n) => n === 2,
    );
  });

  test("an automation's request just before an update of bb's that changed nothing", async () => {
    const { started, clock, skew, delegate, event } = await workspace();
    const body = event("theirs");
    clock.now += HOUR;
    // Linear answers with the time of the issue's last change, an hour ago.
    skew.ms = -HOUR;
    await delegate("update");
    clock.now += 2 * MINUTE;
    expect(await deliver(started.loaded, body)).toBe("recorded");
  });

  test("`bb linear session start` on an issue bb delegated to itself", async () => {
    const { started, linear, clock, delegate, event } = await workspace();
    await delegate();
    started.world.events.set("thr_bb", []);
    const { harness, store } = started.loaded;
    const { stdout } = await harness.behavior.runCli(
      ["session", "start", "ENG-42", "--thread", "thr_bb", "--json"],
      {} as never,
    );
    const { sessionId } = JSON.parse(stdout);
    expect(linear.sessions.map((s) => s.id)).toEqual([sessionId]);
    const body = event(sessionId);
    clock.now += 4 * HOUR;
    expect(await deliver(started.loaded, body)).toBe("duplicate");
    expect(store.session(sessionId)).toMatchObject({ origin: "bb", threadId: "thr_bb" });
  });
});

describe("how long bb remembers its delegations", () => {
  const remembered = ({ bb }: Pick<Loaded, "bb">) =>
    bb.storage.database().prepare("SELECT count(*) FROM delegation_windows").pluck().get();
  /** Logs an event that arrives now; nothing reads it until the services run. */
  const log = (
    { store }: Pick<Loaded, "store">,
    receivedAt: number,
    payload: string,
    type = "AgentSessionEvent",
    action = "created",
  ) => {
    const id = crypto.randomUUID();
    const { agentSession, webhookTimestamp } = JSON.parse(payload);
    store.appendEvent({
      deliveryId: id,
      bodySha256: id,
      type,
      action,
      organizationId: org,
      agentSessionId: agentSession.id,
      webhookTimestamp,
      receivedAt,
      payload,
      hookdeckEventId: null,
      hookdeckAttempt: null,
    });
  };

  test("past the oldest delivery the listener accepts, then the next one deletes them", async () => {
    const { started, clock } = await workspace();
    const { store } = started.loaded;
    expect(DELEGATION_RETENTION_MS).toBeGreaterThan(MAX_AGE_MS + 7 * HOUR);
    const at = clock.now;
    for (let n = 0; n < 50; n++) store.beginDelegation(org, `issue-${n}`).confirmed(clock.now);
    clock.now = at + DELEGATION_SLACK_MS + DELEGATION_RETENTION_MS - 1;
    store.beginDelegation(org, "next").confirmed(clock.now);
    expect(remembered(started.loaded)).toBe(51);
    expect(store.selfDelegated(org, "issue-0", at)).toBe(true);
    clock.now += 1;
    store.beginDelegation(org, "last").confirmed(clock.now);
    expect(remembered(started.loaded)).toBe(2);
  });

  test("no longer when some delivery waits at every write", async () => {
    const { started, clock, issueId, event } = await workspace([], false);
    const { store } = started.loaded;
    for (let day = 0; day < 100; day++) {
      log(started.loaded, clock.now, event(`waiting-${day}`));
      store.beginDelegation(org, issueId).confirmed(clock.now);
      store.finishEvent(store.pendingEvents(1)[0]!.seq, "recorded", clock.now);
      clock.now += 24 * HOUR;
    }
    expect(remembered(started.loaded)).toBe(9);
  });

  test("while a session event that may need one waits for ingest, and no older ones", async () => {
    const { started, clock, issueId, event } = await workspace([], false);
    const { store } = started.loaded;
    store.beginDelegation(org, "older").confirmed(clock.now);
    clock.now += 2 * 24 * HOUR;
    store.beginDelegation(org, issueId).confirmed(clock.now);
    const at = clock.now;
    const body = event("own");
    clock.now += MAX_AGE_MS;
    log(started.loaded, clock.now, body);
    clock.now += 3 * 24 * HOUR;
    store.beginDelegation(org, "next").confirmed(clock.now);
    expect(store.selfDelegated(org, "older", at - 2 * 24 * HOUR)).toBe(false);
    expect(store.selfDelegated(org, issueId, at)).toBe(true);
    started.run();
    await waitFor(
      () => store.pendingEvents(1).length,
      (n) => n === 0,
    );
    expect(store.session("own")).toBeNull();
    expect(store.ignoredSelf(org, "own")).toBe(true);
    store.beginDelegation(org, "last").confirmed(clock.now);
    expect(store.selfDelegated(org, issueId, at)).toBe(false);
  });

  test.each([
    ["Issue", "update"],
    ["AgentSessionEvent", "prompted"],
  ])("no longer for a waiting %s %s event, which needs none", async (type, action) => {
    const { started, clock, issueId, event } = await workspace([], false);
    const { store } = started.loaded;
    store.beginDelegation(org, issueId).confirmed(clock.now);
    log(started.loaded, clock.now, event("own"), type, action);
    clock.now += 9 * 24 * HOUR;
    store.beginDelegation(org, "next").confirmed(clock.now);
    expect(remembered(started.loaded)).toBe(1);
  });

  test("and deleting them reads the waiting events once, never the whole log or a payload", async () => {
    const { started } = await workspace([], false);
    const { store, bb } = started.loaded;
    const db = bb.storage.database();
    using prepare = vi.spyOn(db, "prepare");
    store.beginDelegation(org, "issue");
    const sql = prepare.mock.calls
      .map(([statement]) => statement)
      .find((statement) => statement.includes("DELETE FROM delegation_windows"))!;
    expect(sql).not.toContain("payload");
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(0, 0) as { detail: string }[];
    const steps = plan.map((step) => step.detail);
    expect(steps).toEqual([
      expect.stringMatching(/^SEARCH delegation_windows .*INDEX delegation_windows_until/),
      expect.stringMatching(/^SCALAR SUBQUERY/),
      expect.stringContaining("webhook_events USING INDEX webhook_events_pending"),
    ]);
  });
});
