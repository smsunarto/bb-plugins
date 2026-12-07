/**
 * Phase 4 (BBP-324): which bb project a session starts in, and the session's
 * plan. The routing rules run step by step on a fake clock against fakes of
 * Linear (repository suggestions, the select question) and bb (its project
 * list), so the question's timeout is reached at once; one test runs the
 * whole select round trip through the webhook listener and the scheduler.
 */
import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vitest";
import { planEntries, readPage } from "../src/server/activities.ts";
import { Linear } from "../src/server/linear.ts";
import { PLAN_INTERVAL_MS, threadMirror } from "../src/server/mirror.ts";
import {
  candidatesFrom,
  matchReply,
  parseRemote,
  rankSuggestions,
  SELECT_TIMEOUT_MS,
  selectOptions,
} from "../src/server/routing.ts";
import { sessionWorker } from "../src/server/sessions.ts";
import {
  agentLinear,
  appendEvent,
  createdEvent,
  type EventRow,
  type LinearScript,
  startPlugin,
  status,
  threadSdk,
  threadWorld,
  turnEvents,
  waitFor,
} from "./session-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A credential in a remote URL, which must never reach Linear. */
const REMOTE_TOKEN = "ghs_0123456789abcdefghij0123456789abcdef";

const PROJECTS = [
  { id: "proj_default", name: "scratch", gitRemoteUrl: null, sources: [{ hostId: "host_main" }] },
  {
    id: "proj_web",
    name: "web",
    gitRemoteUrl: `https://x-access-token:${REMOTE_TOKEN}@github.com/acme/web.git`,
    sources: [{ hostId: "host_main" }],
  },
  {
    id: "proj_api",
    name: "api",
    gitRemoteUrl: "git@github.com:acme/api.git",
    sources: [{ hostId: "host_main" }],
  },
  // No checkout on a machine: a thread cannot start there, so it is never offered.
  { id: "proj_docs", name: "docs", gitRemoteUrl: "https://github.com/acme/docs", sources: [] },
];

const SETTINGS = {
  projectMap: "ENG=proj_eng",
  defaultProject: "proj_default",
  routingConfidence: 0.8,
  threadProvider: "",
  threadModel: "",
  oauthRedirectBaseUrl: "",
};

type Activity = ReturnType<typeof agentLinear>["activities"][number];
const ofType = (linear: ReturnType<typeof agentLinear>, type: string) =>
  linear.activities.filter((a) => a.content.type === type);
const optionsOf = (activity: Activity) =>
  (activity as unknown as { signalMetadata: { options: Array<{ label: string; value: string }> } })
    .signalMetadata.options;

/** Logs a webhook event the way the listener does, so ingest picks it up. */
function logEvent(
  store: Awaited<ReturnType<typeof startPlugin>>["loaded"]["store"],
  payload: string,
  at: number,
) {
  const parsed = JSON.parse(payload) as { action: string };
  store.appendEvent({
    deliveryId: crypto.randomUUID(),
    bodySha256: crypto.randomUUID(),
    type: "AgentSessionEvent",
    action: parsed.action,
    organizationId: "org-1",
    agentSessionId: "session-1",
    webhookTimestamp: at,
    receivedAt: at,
    payload,
    hookdeckEventId: null,
    hookdeckAttempt: null,
  });
}

function promptedEvent(activityId: string, body: string | null, at: number, stop = false) {
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "prompted",
    organizationId: "org-1",
    webhookTimestamp: at,
    agentSession: { id: "session-1" },
    agentActivity: {
      id: activityId,
      createdAt: new Date(at).toISOString(),
      ...(body === null ? {} : { body }),
      ...(stop ? { signal: "stop" } : {}),
      user: { name: "Jane Doe" },
    },
  });
}

/**
 * A session for an issue of team `team`, acknowledged and due to start, and
 * its start lane to step by hand on a clock that only moves when a test moves
 * it.
 */
async function routeLanes(
  options: {
    script?: LinearScript;
    team?: string;
    settings?: Partial<typeof SETTINGS>;
    projects?: typeof PROJECTS;
  } = {},
) {
  const team = options.team ?? "WEB";
  const world = threadWorld({ projects: options.projects ?? PROJECTS });
  const linear = agentLinear({
    ...options.script,
    issue: { teamKey: team, ...options.script?.issue },
  });
  const started = await startPlugin({ services: false, linear, world });
  cleanups.push(started.stop);
  let t = Date.now();
  const now = () => t;
  const { store } = started.loaded;
  const settings = { ...SETTINGS, ...options.settings };
  const worker = sessionWorker({
    sdk: threadSdk(world) as never,
    store,
    now,
    settings: () => settings as never,
    appUrl: () => "http://bb.test",
    secrets: () => [],
    track: () => {},
  });
  logEvent(store, createdEvent(t, { teamKey: team }), t);
  worker.ingest();
  store.patchSession("session-1", { ackAt: t, ackDueAt: null, startDueAt: t }, t);
  const layer = Linear.layer({ store, now, fetch: linear.fetch } as never);
  const run = <A, E>(effect: Effect.Effect<A, E, Linear>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, never>);
  const row = () => store.session("session-1")!;
  return {
    started,
    linear,
    world,
    store,
    row,
    now,
    advance: (ms: number) => (t += ms),
    start: () => run(worker.start(row())),
    /** A message in the session, as Linear sends it, ingested at once. */
    reply: (activityId: string, body: string | null, stop = false) => {
      logEvent(store, promptedEvent(activityId, body, t, stop), t);
      worker.ingest();
    },
  };
}

describe("routing rules, pure", () => {
  test("a git remote becomes host and owner/repo, with credentials and ports dropped", () => {
    expect(parseRemote(`https://user:${REMOTE_TOKEN}@github.com/acme/web.git`)).toEqual({
      hostname: "github.com",
      fullName: "acme/web",
    });
    expect(parseRemote("git@github.com:acme/api.git")).toEqual({
      hostname: "github.com",
      fullName: "acme/api",
    });
    expect(parseRemote("ssh://git@gitlab.example.com:2222/group/sub/repo.git")).toEqual({
      hostname: "gitlab.example.com",
      fullName: "group/sub/repo",
    });
    expect(parseRemote("/home/me/repo")).toBeNull();
    expect(parseRemote("file:///home/me/repo.git")).toBeNull();
    expect(parseRemote(null)).toBeNull();
  });

  test("only suggestions naming a candidate count, most confident first", () => {
    const candidates = candidatesFrom(PROJECTS);
    expect(candidates.map((c) => c.projectId)).toEqual(["proj_default", "proj_web", "proj_api"]);
    const ranked = rankSuggestions(
      [
        { repositoryFullName: "acme/api", hostname: "github.com", confidence: 0.4 },
        { repositoryFullName: "evil/elsewhere", hostname: "github.com", confidence: 0.99 },
        { repositoryFullName: "acme/web", hostname: "gitlab.com", confidence: 0.98 },
        { repositoryFullName: "ACME/WEB", confidence: 0.7 },
      ],
      candidates,
    );
    expect(ranked.map((r) => [r.candidate.projectId, r.confidence])).toEqual([
      ["proj_web", 0.7],
      ["proj_api", 0.4],
    ]);
  });

  test("the question offers suggestions first, then the default, at most 10, each value unique", () => {
    const many = Array.from({ length: 14 }, (_, i) => ({
      id: `proj_${i}`,
      name: i === 3 ? "dup" : i === 4 ? "dup" : `p${i}`,
      gitRemoteUrl: i < 2 ? "https://github.com/acme/shared" : null,
      sources: [{ hostId: "h" }],
    }));
    const candidates = candidatesFrom(many);
    const options = selectOptions(candidates, [{ candidate: candidates[12]! }], "proj_9");
    expect(options).toHaveLength(10);
    expect(options.map((o) => o.projectId).slice(0, 3)).toEqual(["proj_12", "proj_9", "proj_0"]);
    expect(new Set(options.map((o) => o.value)).size).toBe(10);
    // Two projects on one remote: neither takes the URL; two of one name: the id tells them apart.
    expect(options.find((o) => o.projectId === "proj_0")?.value).toBe("p0");
    expect(options.find((o) => o.projectId === "proj_3")?.value).toBe("dup (proj_3)");
  });

  test("a reply picks by value, label, owner/repo or repo name as the whole reply, and never guesses", () => {
    const options = selectOptions(candidatesFrom(PROJECTS), [], "proj_default");
    expect(options.map((o) => o.value)).toEqual([
      "scratch",
      "https://github.com/acme/web",
      "https://github.com/acme/api",
    ]);
    const pick = (body: string) => matchReply(body, options)?.projectId ?? null;
    expect(pick("https://github.com/acme/api")).toBe("proj_api");
    expect(pick("  API ")).toBe("proj_api");
    expect(pick("acme/web")).toBe("proj_web");
    expect(pick("web")).toBe("proj_web");
    // A sentence that mentions a project is not a pick: no guessing.
    expect(pick("please use the web repo")).toBeNull();
    expect(pick("web or api, either")).toBeNull();
    expect(pick("somewhere else")).toBeNull();
    // A project id is never taken from the reply.
    expect(pick("proj_api")).toBeNull();
  });
});

describe("routing a new session", () => {
  test("mapping: a team/label entry wins over the team's entry, and Linear is not asked", async () => {
    const x = await routeLanes({
      team: "ENG",
      script: { issue: { labels: ["Bug", "Backend"] } },
      settings: { projectMap: "ENG=proj_eng\nENG/backend=proj_api" },
    });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_api"]);
    expect(x.row()).toMatchObject({ routeRule: "mapping", routeDetail: "ENG/backend" });
    expect(x.linear.opsNamed("IssueRepositorySuggestions")).toHaveLength(0);
    const [shown] = (await status(x.started.loaded.harness)).sessions.list as unknown as Array<{
      projectId: string;
      route: { rule: string; detail: string };
    }>;
    expect(shown).toMatchObject({ projectId: "proj_api", route: { rule: "mapping" } });
  });

  test("mapping: without a matching label the team's plain entry applies", async () => {
    const x = await routeLanes({
      team: "ENG",
      script: { issue: { labels: ["Frontend"] } },
      settings: { projectMap: "ENG/backend=proj_api, ENG=proj_eng" },
    });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_eng"]);
    expect(x.row()).toMatchObject({ routeRule: "mapping", routeDetail: "ENG" });
  });

  test("suggestion: a confident top suggestion picks its project; Linear sees only host and owner/repo", async () => {
    const x = await routeLanes({
      script: {
        suggestions: [
          { repositoryFullName: "acme/api", hostname: "github.com", confidence: 0.3 },
          { repositoryFullName: "acme/web", hostname: "github.com", confidence: 0.85 },
        ],
      },
    });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_web"]);
    expect(x.row()).toMatchObject({ routeRule: "suggestion", routeDetail: "acme/web at 0.85" });
    const [asked] = x.linear.opsNamed("IssueRepositorySuggestions");
    expect(asked?.variables).toMatchObject({
      issueId: "issue-1",
      agentSessionId: "session-1",
      candidates: [
        { hostname: "github.com", repositoryFullName: "acme/web" },
        { hostname: "github.com", repositoryFullName: "acme/api" },
      ],
    });
    expect(JSON.stringify(x.linear.ops)).not.toContain(REMOTE_TOKEN);
    expect(ofType(x.linear, "elicitation")).toHaveLength(0);
  });

  test("suggestion: the threshold is a setting", async () => {
    const x = await routeLanes({
      script: { suggestions: [{ repositoryFullName: "acme/api", confidence: 0.6 }] },
      settings: { routingConfidence: 0.5 },
    });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_api"]);
    expect(x.row().routeRule).toBe("suggestion");
  });

  test("select: below the threshold bb asks; the pick starts there and never reaches bb", async () => {
    const x = await routeLanes({
      script: { suggestions: [{ repositoryFullName: "acme/web", confidence: 0.6 }] },
    });
    await x.start();
    expect(x.world.spawns).toHaveLength(0);
    const [question] = ofType(x.linear, "elicitation");
    expect(question).toMatchObject({ signal: "select" });
    expect(optionsOf(question!)).toEqual([
      { label: "web", value: "https://github.com/acme/web" },
      { label: "scratch", value: "scratch" },
      { label: "api", value: "https://github.com/acme/api" },
    ]);
    expect(x.row()).toMatchObject({
      routeState: "selecting",
      startDueAt: x.now() + SELECT_TIMEOUT_MS,
    });
    const status1 = await status(x.started.loaded.harness);
    expect(status1.sessions.list[0]).toMatchObject({ route: { rule: "select", waiting: true } });

    // Linear sends the picked option as a prompt; it is due at once.
    x.advance(30_000);
    x.reply("act-pick", "https://github.com/acme/api");
    expect(x.row().startDueAt).toBe(x.now());
    expect(x.store.prompt("act-pick")).toMatchObject({ status: "done", outcome: "select-reply" });
    expect(x.store.nextPrompt("session-1", "message")).toBeNull();
    expect(x.store.dueAcks("session-1", x.now() + 60_000)).toHaveLength(0);
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_api"]);
    expect(x.row()).toMatchObject({
      routeRule: "select",
      routeDetail: "picked api",
      routeState: null,
    });
    expect(String(x.world.spawns[0]?.prompt)).not.toContain("acme/api");
    expect(ofType(x.linear, "thought").map((a) => a.content.body)).toEqual([
      "Starting in the bb project api.",
    ]);
    // A replay of the pick finds its row: still not a follow-up.
    x.reply("act-pick", "https://github.com/acme/api");
    expect(x.store.nextPrompt("session-1", "message")).toBeNull();
  });

  test("select: a pick by label works too", async () => {
    const x = await routeLanes();
    await x.start();
    x.reply("act-pick", "Web");
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_web"]);
  });

  test("select timeout: with no answer the default project starts and Linear is told; a late pick is still kept from bb", async () => {
    const x = await routeLanes();
    await x.start();
    expect(ofType(x.linear, "elicitation")).toHaveLength(1);
    x.advance(SELECT_TIMEOUT_MS - 1_000);
    await x.start();
    expect(x.world.spawns).toHaveLength(0);
    expect(ofType(x.linear, "elicitation")).toHaveLength(1);
    x.advance(1_000);
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_default"]);
    expect(x.row()).toMatchObject({
      routeRule: "default",
      routeDetail: "no answer within 10 minutes",
    });
    expect(ofType(x.linear, "thought").at(-1)?.content.body).toBe(
      "No project was picked within 10 minutes, so bb starts in its default project.",
    );
    x.reply("act-late", "https://github.com/acme/web");
    expect(x.store.prompt("act-late")).toMatchObject({ outcome: "select-late" });
    expect(x.store.nextPrompt("session-1", "message")).toBeNull();
    // Anything else is a follow-up as before.
    x.reply("act-next", "Also update the docs.");
    expect(x.store.nextPrompt("session-1", "message")?.activityId).toBe("act-next");
  });

  test("select: free text that names no option uses the default, and is not passed on", async () => {
    const x = await routeLanes();
    await x.start();
    x.reply("act-free", "wherever you think is best");
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_default"]);
    expect(x.row()).toMatchObject({
      routeRule: "default",
      routeDetail: "the answer named none of the projects offered",
    });
    expect(x.store.nextPrompt("session-1", "message")).toBeNull();
  });

  test("fallbacks: a failed suggestion query asks; a failed question uses the default", async () => {
    const asks = await routeLanes({
      script: { fail: { IssueRepositorySuggestions: [{ status: 500 }] } },
    });
    await asks.start();
    expect(ofType(asks.linear, "elicitation")).toHaveLength(1);
    expect(asks.row().startAttempts).toBe(0);

    const defaults = await routeLanes({
      script: { fail: { AgentActivityCreate: [{ status: 400 }] } },
    });
    await defaults.start();
    expect(defaults.world.spawns.map((s) => s.projectId)).toEqual(["proj_default"]);
    expect(defaults.row()).toMatchObject({
      routeRule: "default",
      routeDetail: "asking which project failed",
    });
  });

  test("default: with no other project to choose from, Linear is neither asked nor queried", async () => {
    const x = await routeLanes({ projects: [PROJECTS[0]!] });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_default"]);
    expect(x.row()).toMatchObject({
      routeRule: "default",
      routeDetail: "no other project to choose from",
    });
    expect(x.linear.ops.map((o) => o.op)).not.toContain("IssueRepositorySuggestions");
  });

  test("the choice sticks: a restart mid-spawn adopts or respawns in the same project without asking again", async () => {
    const x = await routeLanes({
      script: { suggestions: [{ repositoryFullName: "acme/api", confidence: 0.9 }] },
    });
    await x.start();
    const asked = x.linear.opsNamed("IssueRepositorySuggestions").length;
    // As a restart that found no spawned thread leaves it.
    x.store.patchSession("session-1", { state: "starting", threadId: null }, x.now());
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_api", "proj_api"]);
    expect(x.linear.opsNamed("IssueRepositorySuggestions")).toHaveLength(asked);
  });

  test("a stop while bb asks ends the question; a later message starts routing afresh", async () => {
    const x = await routeLanes();
    await x.start();
    x.reply("act-stop", null, true);
    expect(x.row()).toMatchObject({ state: "stopped", routeState: null, routeOptions: null });
    x.advance(1_000);
    x.reply("act-again", "Please go ahead.");
    // Not taken as an answer: it is a follow-up that waits for the thread.
    expect(x.store.prompt("act-again")).toMatchObject({ status: "pending" });
  });

  test("end to end: the select reply is consumed through the webhook and the scheduler", async () => {
    const world = threadWorld({ projects: PROJECTS });
    const linear = agentLinear({
      issue: { teamKey: "WEB" },
      suggestions: [{ repositoryFullName: "acme/web", confidence: 0.5 }],
    });
    const started = await startPlugin({ world, linear });
    cleanups.push(started.stop);
    await started.deliver(createdEvent(Date.now(), { teamKey: "WEB" }));
    const [question] = await waitFor(
      () => ofType(linear, "elicitation"),
      (found) => found.length === 1,
    );
    const value = optionsOf(question!).find((o) => o.label === "api")!.value;
    await started.deliver(promptedEvent("act-e2e", value, Date.now()));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(world.spawns[0]?.projectId).toBe("proj_api");
    await waitFor(
      () => linear.opsNamed("AgentSessionUpdate").length,
      (n) => n >= 1,
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(world.sendCalls).toBe(0);
    expect(linear.activities.map((a) => a.content.body ?? a.content.action)).not.toContain(
      "bb will pass this on once its thread starts.",
    );
    const shown = (await status(started.loaded.harness)) as unknown as {
      routing: { projectMap: unknown[]; suggestionConfidence: number; defaultProject: string };
      sessions: { list: Array<{ projectId: string; route: { rule: string; detail: string } }> };
    };
    expect(shown.routing).toMatchObject({
      suggestionConfidence: 0.8,
      defaultProject: "proj_default",
    });
    expect(shown.sessions.list[0]).toMatchObject({
      projectId: "proj_api",
      route: { rule: "select", detail: "picked api" },
    });
    const text = (await started.loaded.harness.behavior.runCli(["status"])).stdout;
    expect(text).toContain("Routing (first rule that picks a project wins):");
    expect(text).toContain("project proj_api (select: picked api)");
  });
});

const planEvent = (
  seq: number,
  steps: Array<{ step: string; status?: string }>,
  extra: Record<string, unknown> = {},
): EventRow => ({
  seq,
  type: "item/completed",
  data: { item: { type: "planSteps", id: `plan-${seq}`, steps, status: "completed", ...extra } },
  scope: { kind: "turn", turnId: "turn-1" },
});

describe("plans", () => {
  test("bb's plan steps become Linear's plan entries, whole, redacted and clipped", () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    expect(
      planEntries(
        [
          { step: "Read the code", status: "completed" },
          { step: "Fix it", status: "active" },
          { step: `Push with ${secret}`, status: "pending" },
          { step: "Old idea", status: "failed" },
          { step: "No status" },
          { step: "   " },
        ],
        [],
      ),
    ).toEqual([
      { content: "Read the code", status: "completed" },
      { content: "Fix it", status: "inProgress" },
      { content: "Push with [redacted]", status: "pending" },
      { content: "Old idea", status: "canceled" },
      { content: "No status", status: "pending" },
    ]);
    expect(planEntries([], [])).toBeNull();
    expect(planEntries([{ step: "x".repeat(900) }], [])?.[0]?.content).toHaveLength(500);
    expect(
      planEntries(
        Array.from({ length: 150 }, (_, i) => ({ step: `s${i}` })),
        [],
      ),
    ).toHaveLength(100);
  });

  test("a read keeps the newest root plan up to the turn's end, legacy events included", () => {
    const from = { turnId: null, turnState: "none" as const, turnMessage: null, cursorSeq: 0 };
    const events: EventRow[] = [
      { seq: 1, type: "turn/started", data: {}, scope: { kind: "turn", turnId: "turn-1" } },
      planEvent(2, [{ step: "a", status: "active" }]),
      { seq: 3, type: "turn/plan/updated", data: { plan: [{ step: "b", status: "failed" }] } },
      planEvent(4, [{ step: "nested" }], { parentToolCallId: "tool-1" }),
      ...turnEvents(5, [], "done").slice(1),
      planEvent(9, [{ step: "after the end" }]),
    ];
    const read = readPage(events, from, []);
    expect(read.final).not.toBeNull();
    expect(read.plan).toEqual({ seq: 3, entries: [{ content: "b", status: "canceled" }] });
  });
});

/** A running session `s` with thread `th`, and its mirror lane to step by hand. */
async function planLanes(script: LinearScript = {}) {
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
      ackDueAt: null,
      ackAt: t,
      linksSet: true,
      issueRead: true,
      issueChecked: true,
    },
    t,
  );
  const layer = Linear.layer({ store, now, fetch: linear.fetch } as never);
  const mirror = threadMirror({ store, now, sdk: threadSdk(world) as never, secrets: () => [] });
  const run = <A, E>(effect: Effect.Effect<A, E, Linear>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, never>);
  const add = (event: Omit<EventRow, "seq">) => {
    appendEvent(world, "th", event);
    store.notePump("s", t);
  };
  return {
    linear,
    store,
    world,
    advance: (ms: number) => (t += ms),
    add,
    addPlan: (steps: Array<{ step: string; status?: string }>) => {
      const { seq: _seq, ...event } = planEvent(0, steps);
      add(event);
    },
    step: () => run(mirror.step(store.session("s")!)),
    plans: () =>
      linear
        .opsNamed("AgentSessionUpdate")
        .map((o) => (o.variables.input as { plan?: unknown }).plan)
        .filter((plan) => plan !== undefined),
  };
}

describe("the plan mirror", () => {
  test("each plan goes whole, throttled; only the newest of a burst goes", async () => {
    const x = await planLanes();
    x.add({ type: "turn/started", data: {}, scope: { kind: "turn", turnId: "turn-1" } });
    x.addPlan([{ step: "Read", status: "active" }, { step: "Fix" }]);
    await x.step();
    expect(x.plans()).toEqual([
      [
        { content: "Read", status: "inProgress" },
        { content: "Fix", status: "pending" },
      ],
    ]);
    x.addPlan([
      { step: "Read", status: "completed" },
      { step: "Fix", status: "active" },
    ]);
    x.addPlan([
      { step: "Read", status: "completed" },
      { step: "Fix", status: "completed" },
      { step: "Test", status: "active" },
    ]);
    await x.step();
    expect(x.plans()).toHaveLength(1);
    expect(x.store.session("s")!.mirrorDueAt).not.toBeNull();
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    expect(x.plans()).toHaveLength(2);
    expect(x.plans()[1]).toEqual([
      { content: "Read", status: "completed" },
      { content: "Fix", status: "completed" },
      { content: "Test", status: "inProgress" },
    ]);
    // No change, no update.
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    expect(x.plans()).toHaveLength(2);
  });

  test("a failed update is tried once more, and a newer plan replaces it; an older one never follows", async () => {
    const x = await planLanes({
      fail: { AgentSessionUpdate: ["lost", { status: 500 }, { status: 500 }] },
    });
    x.addPlan([{ step: "one" }]);
    await x.step();
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    // Two tries, both failed: dropped.
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    expect(x.linear.opsNamed("AgentSessionUpdate")).toHaveLength(2);
    x.addPlan([{ step: "two" }]);
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    const sent = x.linear
      .opsNamed("AgentSessionUpdate")
      .map((o) => (o.variables.input as { plan: Array<{ content: string }> }).plan[0]?.content);
    expect(sent).toEqual(["one", "one", "two", "two"]);
  });

  test("a plan read while a stop holds the session silent is not sent", async () => {
    const x = await planLanes();
    x.store.patchSession("s", { stopAt: Date.now() }, Date.now());
    x.addPlan([{ step: "after the stop" }]);
    await x.step();
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    expect(x.plans()).toHaveLength(0);
  });
});
