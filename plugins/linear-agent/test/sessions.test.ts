import { Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { final } from "../src/server/activities.ts";
import { issueStart } from "../src/server/agent-api.ts";
import { questionNotice } from "../src/server/conversation.ts";
import { Linear } from "../src/server/linear.ts";
import { sessionWorker } from "../src/server/sessions.ts";
import { settingsDescriptors, withoutUrlCredentials } from "../src/server/settings.ts";
import { SECRETS, sign } from "./fixtures.ts";
import {
  agentLinear,
  commandEvents,
  createdEvent,
  expectNoSecret,
  type LinearScript,
  notRouting,
  postedText,
  seedOutboundSession,
  seedRunningSession,
  seedSessionRow,
  sessionServices,
  sleep,
  type Started,
  status,
  threadWorld,
  turnEvents,
  useSessionHarness,
  waitFor,
} from "./session-fixtures.ts";

const { cleanups, start, restart, lanes } = useSessionHarness();

type Store = Started["loaded"]["store"];

const seedIndexed = (
  store: Store,
  index: number,
  extra: { environmentId?: string; createdAt?: number; threadId?: string } = {},
) =>
  seedRunningSession(store, {
    sessionId: `s${index}`,
    threadId: extra.threadId ?? `thr_s${index}`,
    eventSeq: 10_000 + index,
    issueIdentifier: `ENG-${index}`,
    environmentId: extra.environmentId,
    createdAt: extra.createdAt,
    patchedAt: Date.now(),
  });

const seedNamed = (store: Store, sessionId: string, threadId: string, at = Date.now()) =>
  seedRunningSession(store, {
    sessionId,
    threadId,
    eventSeq: 500 + store.statusSessions(1_000).length,
    environmentId: `env_${threadId}`,
    ackDueAt: null,
    createdAt: at,
  });

describe("session start", () => {
  test("a title carrying a credential is redacted before the session stores it", async () => {
    const marker = `ghp_${"Z".repeat(36)}`;
    const { deliver, world, loaded } = await start({
      linear: agentLinear({ issue: { title: `Rotate ${marker}` } }),
    });
    await deliver(
      createdEvent(Date.now(), {
        promptContext: `<issue identifier="ENG-42"><title>Rotate ${marker}</title></issue>`,
      }),
    );
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(loaded.store.session("session-1")!.issueTitle).toBe("Rotate [redacted]");
    expect(world.spawns[0]!.title).not.toContain(marker);
    expect(world.spawns[0]!.prompt).not.toContain(marker);
  });

  test("duplicate, replayed and re-signed created events never spawn twice, across a restart", async () => {
    const started = await start();
    const sent = Date.now();
    await Promise.all([
      started.deliver(createdEvent(sent), "delivery-a"),
      started.deliver(createdEvent(sent + 1), "delivery-b"),
    ]);
    await waitFor(
      () => started.linear.opsNamed("IssueMove").length,
      (n) => n === 1,
    );
    expect(started.world.spawns).toHaveLength(1);

    const reloaded = await restart(started);
    const after = await waitFor(
      () => status(reloaded.harness),
      (s) => s.listener.state === "listening",
    );
    const port = after.listener.state === "listening" ? after.listener.port : 0;
    const body = createdEvent(sent + 2);
    await fetch(`http://127.0.0.1:${port}/linear/webhook`, {
      method: "POST",
      headers: { "linear-signature": sign(body), "linear-delivery": "delivery-c" },
      body,
    });
    await waitFor(
      () => reloaded.store.eventCount(),
      (n) => n === 3,
    );
    await waitFor(
      () => reloaded.store.pendingEvents(10).length,
      (n) => n === 0,
    );
    await sleep(120);
    expect(started.world.spawns).toHaveLength(1);
    expect(reloaded.store.session("session-1")?.threadId).toBe("thr_1");
    expect(
      started.linear.activities.filter((a) => a.content.type === "thought" && notRouting(a)),
    ).toHaveLength(1);
  });

  test("a spawn resumed from a row an older version wrote redacts its stored title", async () => {
    const marker = `ghp_${"W".repeat(36)}`;
    const world = threadWorld();
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    await started.deliver(
      createdEvent(Date.now(), {
        promptContext: `<issue identifier="ENG-42"><title>Rotate ${marker}</title></issue>`,
      }),
    );
    const store = started.loaded.store;
    await waitFor(
      () => store.eventCount(),
      (n) => n === 1,
    );
    // As the version before titles were redacted left it: read, unredacted, not spawned yet.
    seedSessionRow(store, {
      sessionId: "session-1",
      eventSeq: 1,
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      issueTitle: `Rotate ${marker}`,
      teamKey: "ENG",
    });
    store.patchSession(
      "session-1",
      {
        state: "starting",
        issueRead: true,
        projectId: "proj_eng",
        ackAt: Date.now(),
        startDueAt: Date.now(),
      },
      Date.now(),
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(world.spawns[0]!.title).toBe("ENG-42: Rotate [redacted]");
    expect(world.spawns[0]!.prompt).toContain("Rotate [redacted]");
    expect(world.spawns[0]!.prompt).not.toContain(marker);
    expect(JSON.stringify(world.spawns)).not.toContain(marker);
  });

  test("finding 9: recovering an interrupted spawn finds its thread past the first page", async () => {
    const world = threadWorld();
    for (let i = 0; i < 250; i += 1) {
      world.existing.push({ id: `thr_other_${i}`, projectId: "proj_eng", sessionId: `other-${i}` });
    }
    // Oldest, so last in bb's newest-first listing.
    world.existing.push({ id: "thr_made", projectId: "proj_eng", sessionId: "session-1" });
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    await started.deliver(createdEvent(Date.now()));
    const store = started.loaded.store;
    await waitFor(
      () => store.eventCount(),
      (n) => n === 1,
    );
    seedSessionRow(store, {
      sessionId: "session-1",
      eventSeq: 1,
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      issueTitle: "Fix login redirect",
      teamKey: "ENG",
    });
    // As a restart in the middle of a spawn leaves the row.
    store.patchSession(
      "session-1",
      {
        state: "starting",
        projectId: "proj_eng",
        ackAt: Date.now(),
        startDueAt: Date.now(),
        issueRead: true,
        branchName: "scott/eng-42-fix-login",
      },
      Date.now(),
    );
    started.run(
      sessionServices(started.loaded.harness).filter((name) => name !== "webhook-listener"),
    );
    const session = await waitFor(
      () => store.session("session-1"),
      (row) => row?.state === "running",
    );
    expect(session?.threadId).toBe("thr_made");
    expect(world.spawns).toHaveLength(0);
  });
});

describe("session retries, rate limits and status", () => {
  test(
    "finding 19: work not started 30 minutes after the request is not started after a restart",
    { timeout: 20_000 },
    async () => {
      const clock = { now: Date.now() };
      let release = () => {};
      const linear = agentLinear({
        fail: { IssueStart: [{ hold: new Promise<void>((resolve) => (release = resolve)) }] },
      });
      cleanups.push(() => release());
      const started = await start({ linear, clock });
      await started.deliver(createdEvent(clock.now));
      await waitFor(
        () => linear.opsNamed("IssueStart").length,
        (n) => n === 1,
      );
      expect(linear.of("session-1").map((a) => a.content.type)).toEqual(["thought"]);
      // bb stops before the spawn and comes back 31 minutes later.
      clock.now += 31 * 60_000;
      const { store } = await restart(started, { now: () => clock.now });
      const session = await waitFor(
        () => store.session("session-1"),
        (row) => row !== null && row.state !== "new" && row.state !== "starting",
        10_000,
      );
      expect(session?.state).toBe("expired");
      expect(started.world.spawns).toHaveLength(0);
      await waitFor(
        () => linear.of("session-1").map((a) => a.content.type),
        (types) => types.includes("error"),
      );
    },
  );

  test(
    "r2 finding 3: with one token left, the issue read and its move are admitted together",
    { timeout: 20_000 },
    async () => {
      const started = await start({ services: false });
      const { store } = started.loaded;
      let t = Date.now();
      const now = () => t;
      seedSessionRow(
        store,
        {
          sessionId: "s",
          eventSeq: 90,
          issueId: "issue-1",
          issueIdentifier: "ENG-42",
          teamKey: "ENG",
        },
        t,
      );
      store.patchSession(
        "s",
        {
          state: "running",
          linksSet: true,
          threadId: "t",
          issueRead: true,
          ackDueAt: null,
          startDueAt: t,
        },
        t,
      );
      const worker = sessionWorker({ store, now } as never);
      const layer = Linear.layer({ store, now, fetch: started.linear.fetch } as never);
      await Effect.runPromise(
        Effect.gen(function* () {
          // 29 reads leave one of the 30 tokens.
          for (let i = 0; i < 29; i += 1) yield* issueStart("org-1", "issue-1");
          for (let i = 0; i < 20 && !store.session("s")!.issueChecked; i += 1) {
            yield* worker.start(store.session("s")!);
            t = Math.max(t, store.session("s")!.startDueAt ?? t);
          }
        }).pipe(Effect.provide(layer)),
      );
      expect(started.linear.opsNamed("IssueMove")).toHaveLength(1);
      expect(started.linear.issue.stateType).toBe("started");
      expect(store.session("s")!.issueChecked).toBe(true);
    },
  );
});

describe("owed writes and rate-gate recovery", () => {
  test("a new session is acknowledged right after an outage of failed responses", async () => {
    const linear = agentLinear();
    const { fetch } = linear;
    let down = true;
    linear.fetch = async (url, init) =>
      down && String(url).includes("graphql")
        ? new Response("bad gateway", { status: 502 })
        : fetch(url, init);
    const clock = { now: Date.now() };
    const { loaded, deliver } = await start({ linear, clock });
    const caller = { experimental_caller: { kind: "plugin", pluginId: "consumer" } } as const;
    const team = { organizationId: "org-1", teamId: crypto.randomUUID() };
    const call = (name: string, input: object) =>
      loaded.harness.behavior.callRpc(name, { ...team, ...input }, caller);
    // Reads, then writes, fail until bb holds both back on its own account.
    const target = { issueId: crypto.randomUUID(), body: "x" };
    for (const [name, input] of [
      ["dataIssue", { id: "A-1" }],
      ["dataCommentCreate", target],
    ] as const)
      for (let refused = false; !refused; clock.now += 1_000)
        refused = JSON.stringify(await call(name, input)).includes("rate_limited");
    for (let n = 0; n < 30; n++, clock.now += 1_000)
      await deliver(createdEvent(clock.now, { sessionId: `down-${n}` }));
    down = false;
    clock.now += 1_000;
    await deliver(createdEvent(clock.now, { sessionId: "after" }));
    await waitFor(
      () => loaded.store.session("after")?.ackAt ?? null,
      (at) => at !== null,
    );
  });

  test("r3 finding 1: with one token left, an accepted acknowledgement is found by its lookup", async () => {
    const x = await lanes({ fail: { AgentActivityCreate: ["lost"] } });
    x.store.patchSession("s", { state: "new", ackAt: null, ackDueAt: x.now() }, x.now());
    await x.run(
      Effect.gen(function* () {
        // 29 reads leave one of the 30 tokens.
        for (let i = 0; i < 29; i += 1) yield* issueStart("org-1", "issue-1");
        for (let i = 0; i < 40 && x.row().ackAt === null; i += 1) {
          yield* x.worker.ack(x.row());
          x.to(x.row().ackDueAt);
        }
      }),
    );
    expect(x.row().ackAt).not.toBeNull();
    expect(x.linear.opsNamed("AgentActivity").length).toBeGreaterThan(0);
    expect(x.linear.opsNamed("AgentActivityCreate").length).toBeLessThan(5);
  });

  test("r3 finding 2: a refused acknowledgement stays pending instead of failing the session", async () => {
    const x = await lanes({ fail: { AgentActivityCreate: [{ status: 403 }] } });
    x.store.patchSession("s", { state: "new", ackAt: null, ackDueAt: x.now() }, x.now());
    await x.run(x.worker.ack(x.row()));
    expect(x.row()).toMatchObject({ state: "new", ackAt: null });
    x.to(x.row().ackDueAt);
    await x.run(x.worker.ack(x.row()));
    expect(x.row().ackAt).not.toBeNull();
    expect(x.row().error).toBeNull();
  });

  test("r3 finding 2: a session that owes Linear a write is listed before newer ones", async () => {
    const x = await lanes();
    x.store.patchSession("s", { prUrl: "https://github.com/acme/x/pull/1" }, x.now());
    x.store.recordActivity("s", "response", x.now());
    for (let i = 0; i < 12; i += 1) {
      seedSessionRow(
        x.store,
        { sessionId: `n${i}`, eventSeq: 2 + i, webhookTimestamp: x.now() },
        x.now() + 1 + i,
      );
      x.store.patchSession(
        `n${i}`,
        { state: "ended", ackAt: x.now(), linksSet: true, issueChecked: true },
        x.now() + 1 + i,
      );
    }
    const { list } = (await status(x.started.loaded.harness)).sessions;
    expect(list[0]).toMatchObject({ sessionId: "s", pending: ["pull request link"] });
  });

  /** Refuses the first link or move, then archives the thread while the start lane backs off. */
  const archivedDuringBackoff = async (script: LinearScript, owed: "linksSet" | "issueChecked") => {
    const x = await lanes(script);
    x.store.patchSession("s", { [owed]: false, startDueAt: x.now() }, x.now());
    await x.run(x.worker.start(x.row()));
    expect(x.row()[owed]).toBe(false);
    x.world.archived.add("th");
    const mirror = x.mirror();
    mirror.onGone(x.row());
    await x.run(mirror.step(x.row()));
    expect(x.row().state).toBe("ended");
    const [shown] = (await status(x.started.loaded.harness)).sessions.list;
    expect(shown?.pending).toEqual([owed === "linksSet" ? "thread link" : "issue move"]);
    x.to(x.row().startDueAt);
    await x.run(x.worker.start(x.row()));
    return x;
  };

  test("r3b finding 1: a refused issue move is still made after the thread is archived", async () => {
    const x = await archivedDuringBackoff(
      { fail: { IssueMove: ["success-false"] } },
      "issueChecked",
    );
    expect(x.linear.issue.stateType).toBe("started");
    expect(x.row()).toMatchObject({ issueChecked: true, startDueAt: null, error: null });
  });
});

describe("activity streaming", () => {
  test("no secret in a command, a step or the reply ever reaches Linear", async () => {
    const world = threadWorld();
    const steps = [
      ...commandEvents(2, `curl -H "Authorization: Bearer ${SECRETS.clientSecret}" https://x`),
      ...commandEvents(4, "git status"),
      ...commandEvents(6, "bun test"),
    ];
    world.events.set(
      "thr_1",
      turnEvents(1, steps, `All done; the key was ${SECRETS.webhookSecret}.`),
    );
    const { deliver, linear } = await start({ world });
    await deliver(createdEvent(Date.now()));
    const posted = await waitFor(
      () => linear.of("session-1"),
      (a) => a.some((row) => row.content.type === "response"),
    );
    expect(posted.at(-1)?.content.type).toBe("response");
    expectNoSecret(postedText(linear), Object.values(SECRETS));
  });

  test("finding 1: a command posts its program names, never its arguments", async () => {
    const commands = [
      "curl -u admin:hunter2pass https://api.example.com/x",
      "mysql -pS3cretPassw0rd shop",
      "DEPLOY_KEY=k3yvalue123456 bun test",
      "curl -H 'Cookie: session=c00kieValue99' https://x.example.com",
      "/bin/bash -lc 'PGPASSWORD=pgpass777 psql -h db.internal'",
    ];
    const world = threadWorld();
    // Each running session's thread runs one of the commands; its step streams.
    commands.forEach((command, i) => {
      world.events.set(`thr_s${i}`, [
        { seq: 1, type: "turn/started", data: {} },
        ...commandEvents(2, command),
      ]);
    });
    const { linear } = await start({
      world,
      before: ({ store }) => commands.forEach((_, i) => seedIndexed(store, i)),
    });
    await waitFor(
      () => linear.activities.filter((a) => a.content.type === "action").length,
      (n) => n === commands.length,
    );
    const text = postedText(linear);
    expect(text).toContain("curl");
    expectNoSecret(text, [
      "hunter2pass",
      "admin:",
      "S3cretPassw0rd",
      "k3yvalue123456",
      "DEPLOY_KEY",
      "c00kieValue99",
      "pgpass777",
      "db.internal",
      "api.example.com",
    ]);
  });

  test(
    "r2 finding 9: one session's refused PR link does not hold another session's",
    { timeout: 20_000 },
    async () => {
      const world = threadWorld();
      const linear = agentLinear();
      const base = linear.fetch;
      let refused = 0;
      linear.fetch = async (...args) => {
        const body = JSON.parse(String(args[1]?.body ?? "{}"));
        if (
          String(body.query).includes("mutation AgentSessionUpdate") &&
          body.variables?.id === "bad"
        ) {
          refused += 1;
          return Response.json({ errors: [{ message: "access denied" }] }, { status: 403 });
        }
        return base(...args);
      };
      const { loaded, run } = await start({ world, linear, services: false });
      for (const id of ["bad", "good"]) {
        seedNamed(loaded.store, id, id);
        world.prs.set(`env_${id}`, { number: 1, url: `https://github.com/acme/${id}/pull/1` });
      }
      run();
      await waitFor(
        () => refused,
        (n) => n >= 1,
      );
      const prUrl = await waitFor(
        () => loaded.store.session("good")?.prUrl ?? null,
        (url) => url !== null,
      );
      expect(prUrl).toBe("https://github.com/acme/good/pull/1");
    },
  );
});

describe("mirror recovery and pull request links", () => {
  test("r3 finding 2: a refused final stays pending and posts once access returns", async () => {
    const x = await lanes({ fail: { AgentActivityCreate: [{ status: 403 }] } });
    x.world.events.set("th", turnEvents(1, [], "finished"));
    const mirror = x.mirror();
    await x.run(mirror.step(x.row()));
    expect(x.row().finalKey).not.toBeNull();
    expect(x.row().error ?? "").toMatch(/403|refused/i);
    const [shown] = (await status(x.started.loaded.harness)).sessions.list;
    expect(shown?.pending).toEqual(["response"]);
    for (let i = 0; i < 5 && x.linear.of("s").length === 0; i += 1) {
      x.to(x.row().mirrorDueAt);
      await x.run(mirror.step(x.row()));
    }
    expect(x.linear.of("s").map((a) => a.content.body)).toEqual(["finished"]);
    expect(x.row().finalKey).toBeNull();
  });

  test("r3 finding 3: an archived thread whose history fails five times still posts its final", async () => {
    const world = threadWorld();
    world.archived.add("th");
    world.events.set("th", turnEvents(1, [], "finished"));
    world.failEventReads.set("th", 5);
    const x = await lanes({}, world);
    x.store.wakeOnStart(x.now());
    const mirror = x.mirror();
    for (let i = 0; i < 10 && x.row().mirrorDueAt !== null; i += 1) {
      x.to(x.row().mirrorDueAt);
      await x.run(mirror.step(x.row()));
    }
    expect(x.linear.of("s").map((a) => a.content.body)).toEqual(["finished"]);
    expect(x.row().state).toBe("ended");
  });
});

describe("BBP-369 #3: credentials in bb's base URL never reach Linear", () => {
  const USERINFO = "linkuser:hunter22-link";
  const linkedUrls = (started: Started) =>
    started.linear
      .opsNamed("AgentSessionUpdate")
      .flatMap(
        (op) =>
          (op.variables.input as { addedExternalUrls?: Array<{ url: string }> })
            .addedExternalUrls ?? [],
      )
      .map((link) => link.url);

  test("the base URL setting refuses userinfo", async () => {
    const schema = settingsDescriptors.oauthRedirectBaseUrl.experimental_schema["~standard"];
    const refused = await schema.validate(`https://${USERINFO}@bb.example.com`);
    expect(JSON.stringify(refused)).toMatch(/credentials/);
    const user = await schema.validate("https://linkuser@bb.example.com");
    expect("issues" in user && user.issues?.length).toBeTruthy();
    expect(await schema.validate("https://bb.example.com")).toEqual({
      value: "https://bb.example.com",
    });
  });

  for (const [name, options] of [
    [
      "bb's own app URL",
      { settings: { oauthRedirectBaseUrl: "" }, appUrl: `https://${USERINFO}@bb.example.net` },
    ],
    [
      "a stored setting from before it was checked",
      { settings: { oauthRedirectBaseUrl: `https://${USERINFO}@bb.example.net/` } },
    ],
  ] as const) {
    test(`the thread link drops userinfo from ${name}`, async () => {
      const started = await start(options);
      await started.deliver(createdEvent(Date.now()));
      const urls = await waitFor(
        () => linkedUrls(started),
        (u) => u.length === 1,
      );
      expect(urls[0]).toMatch(/^https:\/\/bb\.example\.net\/projects\/proj_eng\/threads\/thr_/);
      expect(JSON.stringify(started.linear.ops)).not.toContain("hunter22");
      expect(started.loaded.store.session("session-1")!.threadUrl).not.toContain("hunter22");
    });
  }

  test("a session row stored with userinfo in its thread URL publishes neither link nor notice with it", async () => {
    const world = threadWorld();
    world.events.set("thr_bb", turnEvents(1, [], "old"));
    const stored = `https://${USERINFO}@bb.example.com/projects/proj_1/threads/thr_bb`;
    // Recorded before the plugin runs, as an earlier version wrote it.
    const started = await start({
      world,
      before: (loaded) => {
        seedOutboundSession(loaded.store, {
          sessionId: "sess-old",
          threadId: "thr_bb",
          threadUrl: stored,
          cursorSeq: 3,
          now: Date.now(),
        });
        // A question notice an earlier version owed, with the URL in its text.
        loaded.store.oweReply(
          "sess-old",
          final("ask:pint_old", {
            type: "elicitation",
            // Unnormalized, with a literal @ inside its password.
            body: `bb's thread is waiting for an answer to a question. Answer it in bb: ${stored.replace("hunter22-link", "hunter22@tail-secret")}.`,
          }),
          Date.now(),
        );
      },
    });
    const urls = await waitFor(
      () => linkedUrls(started),
      (u) => u.length === 1,
    );
    expect(urls[0]).toBe("https://bb.example.com/projects/proj_1/threads/thr_bb");
    const [owed] = await waitFor(
      () => started.linear.of("sess-old").filter((a) => a.content.type === "elicitation"),
      (a) => a.length === 1,
    );
    expect(owed!.content.body).toContain("https://bb.example.com/projects/proj_1/threads/thr_bb");
    const notice = questionNotice(
      { id: "pint_1", threadId: "thr_bb", payload: { kind: "user_question" } } as never,
      stored,
    );
    expect(notice.body).not.toContain("hunter22");
    expect(notice.body).toContain("https://bb.example.com/projects/proj_1/threads/thr_bb");
    expect(JSON.stringify(started.linear.ops)).not.toContain("hunter22");
    expect(JSON.stringify(started.linear.ops)).not.toContain("tail-secret");
  });

  test("review 5: a URL with a literal @ in its password loses the whole userinfo", () => {
    expect(
      withoutUrlCredentials(
        "Answer it in bb: https://linkuser:hunter22@tail-secret@bb.example.com/projects/p/threads/t.",
      ),
    ).toBe("Answer it in bb: https://bb.example.com/projects/p/threads/t.");
    expect(withoutUrlCredentials("see https://bb.example.com/a@b and http://x/y")).toBe(
      "see https://bb.example.com/a@b and http://x/y",
    );
  });
});
