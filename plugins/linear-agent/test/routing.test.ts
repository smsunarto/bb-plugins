/**
 * Phase 4 (BBP-324): which bb project a session starts in, and the session's
 * plan. The routing rules run step by step on a fake clock against fakes of
 * Linear (repository suggestions) and bb (its project list); one test runs a
 * session through the webhook listener and the scheduler.
 */
import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vitest";
import { planEntries, readPage } from "../src/server/activities.ts";
import { Linear } from "../src/server/linear.ts";
import { PLAN_INTERVAL_MS, threadMirror } from "../src/server/mirror.ts";
import {
  candidatesFrom,
  MAX_SUGGESTION_CANDIDATES,
  parseRemote,
  rankSuggestions,
  suggestionCandidates,
} from "../src/server/routing.ts";
import { sessionWorker } from "../src/server/sessions.ts";
import { mappedProject, parseProjectMap } from "../src/server/settings.ts";
import {
  agentLinear,
  appendEvent,
  createdEvent,
  type EventRow,
  type LinearScript,
  seedWorkspace,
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
  // No checkout on a machine: a thread cannot start there, so it is never a candidate.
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

const thoughts = (linear: ReturnType<typeof agentLinear>) =>
  linear.activities.filter((a) => a.content.type === "thought").map((a) => a.content.body);

/**
 * A session for an issue of team `team`, acknowledged and due to start, and
 * its start lane to step by hand.
 */
async function routeLanes(
  options: {
    script?: LinearScript;
    team?: string;
    settings?: Partial<typeof SETTINGS>;
    projects?: typeof PROJECTS;
    /** The session's workspace; org-1 is always installed, and so is this one. */
    organizationId?: string;
  } = {},
) {
  const team = options.team ?? "WEB";
  const organizationId = options.organizationId ?? "org-1";
  const world = threadWorld({ projects: options.projects ?? PROJECTS });
  const linear = agentLinear({
    ...options.script,
    issue: { teamKey: team, ...options.script?.issue },
  });
  const started = await startPlugin({ services: false, linear, world });
  cleanups.push(started.stop);
  const t = Date.now();
  const now = () => t;
  const { store } = started.loaded;
  if (organizationId !== "org-1") seedWorkspace(store, organizationId, t);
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
  const payload = createdEvent(t, { teamKey: team, organizationId });
  store.appendEvent({
    deliveryId: "created",
    bodySha256: "created",
    type: "AgentSessionEvent",
    action: "created",
    organizationId,
    agentSessionId: "session-1",
    webhookTimestamp: t,
    receivedAt: t,
    payload,
    hookdeckEventId: null,
    hookdeckAttempt: null,
  });
  worker.ingest();
  store.patchSession("session-1", { ackAt: t, ackDueAt: null, startDueAt: t }, t);
  const layer = Linear.layer({ store, now, fetch: linear.fetch } as never);
  const run = <A, E>(effect: Effect.Effect<A, E, Linear>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, never>);
  const row = () => store.session("session-1")!;
  return { started, linear, world, store, row, start: () => run(worker.start(row())) };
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

  test("only suggestions naming a repository bb sent count, most confident first", () => {
    const sent = suggestionCandidates(candidatesFrom(PROJECTS));
    expect(sent.map(({ candidate }) => candidate.projectId)).toEqual(["proj_web", "proj_api"]);
    const ranked = rankSuggestions(
      [
        { repositoryFullName: "acme/api", hostname: "github.com", confidence: 0.4 },
        { repositoryFullName: "evil/elsewhere", hostname: "github.com", confidence: 0.99 },
        { repositoryFullName: "acme/web", hostname: "gitlab.com", confidence: 0.98 },
        { repositoryFullName: "ACME/WEB", confidence: 0.7 },
      ],
      sent,
    );
    expect(ranked.map((r) => [r.candidate.projectId, r.confidence])).toEqual([
      ["proj_web", 0.7],
      ["proj_api", 0.4],
    ]);
  });

  test("r1 finding 11: a repository bb did not send never counts, and a hostless name must be unique", () => {
    const many = Array.from({ length: MAX_SUGGESTION_CANDIDATES + 1 }, (_, i) => ({
      id: `proj_${i}`,
      name: `p${i}`,
      gitRemoteUrl: `https://github.com/acme/r${i}`,
      sources: [{ hostId: "h" }],
    }));
    const sent = suggestionCandidates(candidatesFrom(many));
    expect(sent).toHaveLength(MAX_SUGGESTION_CANDIDATES);
    const last = `acme/r${MAX_SUGGESTION_CANDIDATES}`;
    expect(
      rankSuggestions([{ repositoryFullName: last, hostname: "github.com", confidence: 1 }], sent),
    ).toEqual([]);

    const twoHosts = suggestionCandidates(
      candidatesFrom([
        {
          id: "proj_gh",
          name: "gh",
          gitRemoteUrl: "https://github.com/acme/app",
          sources: [{ hostId: "h" }],
        },
        {
          id: "proj_gl",
          name: "gl",
          gitRemoteUrl: "https://gitlab.com/acme/app",
          sources: [{ hostId: "h" }],
        },
      ]),
    );
    expect(
      rankSuggestions([{ repositoryFullName: "acme/app", confidence: 0.9 }], twoHosts),
    ).toEqual([]);
    expect(
      rankSuggestions(
        [{ repositoryFullName: "acme/app", hostname: "gitlab.com", confidence: 0.9 }],
        twoHosts,
      ).map((r) => r.candidate.projectId),
    ).toEqual(["proj_gl"]);
  });

  test("r1 finding 9: a later plain entry for a team overrides an earlier one, as before labels", () => {
    const pick = (projectMap: string, labels: string[] = []) =>
      mappedProject({ projectMap } as never, "ENG", labels)?.projectId ?? null;
    expect(pick("ENG=proj_web,ENG=proj_api")).toBe("proj_api");
    expect(pick("ENG/bug=proj_a, ENG/Bug=proj_b, ENG=proj_c", ["bug"])).toBe("proj_b");
    expect(pick("ENG/bug=proj_a, ENG=proj_c", ["feature"])).toBe("proj_c");
    expect(pick("OPS=proj_ops")).toBeNull();
  });
});

describe("BBP-369 #5: routing by workspace", () => {
  test("entries may name a workspace; old entries parse as before, for every workspace", () => {
    const old = parseProjectMap("ENG=proj_eng\nOPS=proj_ops, ENG/Backend=proj_def");
    expect(old).toEqual({
      ok: true,
      entries: [
        { workspace: null, team: "ENG", label: null, projectId: "proj_eng" },
        { workspace: null, team: "OPS", label: null, projectId: "proj_ops" },
        { workspace: null, team: "ENG", label: "Backend", projectId: "proj_def" },
      ],
    });
    const scoped = parseProjectMap(
      "acme:ENG=proj_a\nacme:ENG/bug=proj_b\nbeta:*=proj_c\nENG/type:bug=proj_d",
    );
    expect(scoped).toEqual({
      ok: true,
      entries: [
        { workspace: "acme", team: "ENG", label: null, projectId: "proj_a" },
        { workspace: "acme", team: "ENG", label: "bug", projectId: "proj_b" },
        { workspace: "beta", team: "*", label: null, projectId: "proj_c" },
        { workspace: null, team: "ENG", label: "type:bug", projectId: "proj_d" },
      ],
    });
    for (const bad of ["*=proj_a", "acme:*/bug=proj_a", "a b:ENG=proj_a", ":ENG=proj_a"]) {
      expect(parseProjectMap(bad).ok).toBe(false);
    }
  });

  test("an entry with no workspace does not route another workspace's team of the same key", async () => {
    // Meant for org-1's ENG; org-2 has an ENG team too.
    const x = await routeLanes({
      team: "ENG",
      organizationId: "org-2",
      settings: { projectMap: "ENG=proj_eng" },
    });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).not.toContain("proj_eng");
    expect(x.row()).toMatchObject({ routeRule: "default", projectId: "proj_default" });
    expect(x.linear.opsNamed("GrantedTeams")).toHaveLength(0);
  });

  test("with several workspaces installed, an entry with no workspace never routes, and no teams are read", async () => {
    // org-1 has no ENG team at all: still ignored, since bb does not look.
    const x = await routeLanes({
      team: "ENG",
      organizationId: "org-2",
      script: { granted: ["OPS"] },
      settings: { projectMap: "ENG=proj_eng\nENG/bug=proj_api" },
    });
    await x.start();
    expect(x.row()).toMatchObject({ routeRule: "default", projectId: "proj_default" });
    expect(x.linear.opsNamed("GrantedTeams")).toHaveLength(0);
  });

  test("entries naming the workspace route the same team key apart", async () => {
    const projectMap = "org-1:ENG=proj_eng\norg-2:ENG=proj_api";
    const b = await routeLanes({ team: "ENG", organizationId: "org-2", settings: { projectMap } });
    await b.start();
    expect(b.row()).toMatchObject({ routeRule: "mapping", projectId: "proj_api" });
    expect(b.row().routeDetail).toBe("org-2:ENG");
    const a = await routeLanes({ team: "ENG", settings: { projectMap } });
    await a.start();
    expect(a.row()).toMatchObject({ routeRule: "mapping", projectId: "proj_eng" });
    expect(a.row().routeDetail).toBe("org-1:ENG");
    // Named entries need no read of the other workspace's teams.
    expect(a.linear.opsNamed("GrantedTeams")).toHaveLength(0);
  });

  test("review 6: an old entry with no workspace does not make another workspace's project eligible", async () => {
    const x = await routeLanes({
      team: "WEB",
      organizationId: "org-2",
      script: { suggestions: [{ repositoryFullName: "acme/web", confidence: 0.95 }] },
      settings: { projectMap: "org-1:WEB=proj_web\nWEB=proj_web" },
    });
    await x.start();
    const sent = x.linear.opsNamed("IssueRepositorySuggestions")[0]?.variables.candidates as Array<{
      repositoryFullName: string;
    }>;
    expect(sent.map((c) => c.repositoryFullName)).not.toContain("acme/web");
    expect(x.row()).toMatchObject({ routeRule: "default", projectId: "proj_default" });
  });

  test("another workspace's projects are never suggested, and a workspace can have its own default", async () => {
    const x = await routeLanes({
      team: "WEB",
      organizationId: "org-2",
      script: { suggestions: [{ repositoryFullName: "acme/web", confidence: 0.95 }] },
      settings: { projectMap: "org-1:WEB=proj_web\norg-2:*=proj_api" },
    });
    await x.start();
    const sent = x.linear.opsNamed("IssueRepositorySuggestions")[0]?.variables.candidates as Array<{
      repositoryFullName: string;
    }>;
    expect(sent.map((c) => c.repositoryFullName)).not.toContain("acme/web");
    expect(x.row()).toMatchObject({ routeRule: "default", projectId: "proj_api" });
  });
});

describe("routing a new session", () => {
  test("mapping: a team/label entry wins over the team's entry; Linear is not asked; the thought names it", async () => {
    const x = await routeLanes({
      team: "ENG",
      script: { issue: { labels: ["Bug", "Backend"] } },
      settings: { projectMap: "ENG=proj_eng\nENG/backend=proj_api" },
    });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_api"]);
    expect(x.row()).toMatchObject({ routeRule: "mapping", routeDetail: "ENG/backend" });
    expect(x.linear.opsNamed("IssueRepositorySuggestions")).toHaveLength(0);
    expect(
      x.linear.activities.find((a) => a.content.body?.toString().startsWith("Working in"))
        ?.ephemeral,
    ).toBe(true);
    expect(thoughts(x.linear)).toEqual(["Working in proj_api (team mapping ENG/backend)."]);
    const [shown] = (await status(x.started.loaded.harness)).sessions.list as unknown as Array<{
      projectId: string;
      route: { rule: string; detail: string };
    }>;
    expect(shown).toMatchObject({ projectId: "proj_api", route: { rule: "mapping" } });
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
    expect(
      x.linear.activities.find((a) => a.content.body?.toString().startsWith("Working in"))
        ?.ephemeral,
    ).toBe(true);
    expect(thoughts(x.linear)).toEqual([
      "Working in proj_web (Linear suggested acme/web at 0.85).",
    ]);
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

  test("default: below the threshold the default project starts, and the thought says why", async () => {
    const x = await routeLanes({
      script: { suggestions: [{ repositoryFullName: "acme/web", confidence: 0.6 }] },
    });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_default"]);
    expect(x.row()).toMatchObject({
      routeRule: "default",
      routeDetail: "no mapping and no confident suggestion",
    });
    expect(x.linear.activities.filter((a) => a.content.type === "elicitation")).toHaveLength(0);
    expect(
      x.linear.activities.find((a) => a.content.body?.toString().startsWith("Working in"))
        ?.ephemeral,
    ).toBe(true);
    expect(thoughts(x.linear)).toEqual([
      "Working in proj_default (default project, no mapping and no confident suggestion).",
    ]);
  });

  test("r1 finding 12: a default project with a remote is still asked about, and wins as a suggestion", async () => {
    const x = await routeLanes({
      projects: [PROJECTS[2]!],
      settings: { defaultProject: "proj_api" },
      script: {
        suggestions: [{ repositoryFullName: "acme/api", hostname: "github.com", confidence: 0.95 }],
      },
    });
    await x.start();
    expect(x.linear.opsNamed("IssueRepositorySuggestions")).toHaveLength(1);
    expect(x.row()).toMatchObject({ routeRule: "suggestion", projectId: "proj_api" });
  });

  test("default: with no remote to ask about, Linear is not queried", async () => {
    const x = await routeLanes({ projects: [PROJECTS[0]!] });
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_default"]);
    expect(x.linear.opsNamed("IssueRepositorySuggestions")).toHaveLength(0);
  });

  test("fallback: a failed suggestion query or project listing uses the default without spending an attempt", async () => {
    const failed = await routeLanes({
      script: { fail: { IssueRepositorySuggestions: [{ status: 500 }] } },
    });
    await failed.start();
    expect(failed.world.spawns.map((s) => s.projectId)).toEqual(["proj_default"]);
    expect(failed.row().startAttempts).toBe(0);

    const unlisted = await routeLanes();
    delete unlisted.world.projects;
    await unlisted.start();
    expect(unlisted.row()).toMatchObject({ routeRule: "default", projectId: "proj_default" });
  });

  test("the choice sticks: a respawn after a restart uses the same project without asking again", async () => {
    const x = await routeLanes({
      script: { suggestions: [{ repositoryFullName: "acme/api", confidence: 0.9 }] },
    });
    await x.start();
    // As a restart that found no spawned thread leaves it.
    x.store.patchSession("session-1", { state: "starting", threadId: null }, Date.now());
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_api", "proj_api"]);
    expect(x.linear.opsNamed("IssueRepositorySuggestions")).toHaveLength(1);
    expect(thoughts(x.linear)).toHaveLength(1);
  });

  test("r1 finding 10: status shows the project of a session routed before routing was recorded", async () => {
    const x = await routeLanes();
    x.store.patchSession("session-1", { projectId: "proj_old" }, Date.now());
    const shown = (await status(x.started.loaded.harness)).sessions.list[0] as unknown as {
      projectId: string;
      route: { rule: string; detail: string | null };
    };
    expect(shown).toMatchObject({
      projectId: "proj_old",
      route: { rule: "unrecorded", detail: null },
    });
    const text = (await x.started.loaded.harness.behavior.runCli(["status"])).stdout;
    expect(text).toContain("project proj_old (unrecorded)");
    // A start after the upgrade keeps that project rather than routing again.
    await x.start();
    expect(x.world.spawns.map((s) => s.projectId)).toEqual(["proj_old"]);
  });

  test("end to end: a suggestion-routed session through the webhook and the scheduler, shown in status", async () => {
    const world = threadWorld({ projects: PROJECTS });
    const linear = agentLinear({
      issue: { teamKey: "WEB" },
      suggestions: [{ repositoryFullName: "acme/api", confidence: 0.9 }],
    });
    const started = await startPlugin({ world, linear });
    cleanups.push(started.stop);
    await started.deliver(createdEvent(Date.now(), { teamKey: "WEB" }));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(world.spawns[0]?.projectId).toBe("proj_api");
    const ack = linear.activities.findIndex((a) =>
      a.content.body?.toString().startsWith("Starting"),
    );
    const routed = linear.activities.findIndex((a) =>
      a.content.body?.toString().startsWith("Working in"),
    );
    expect(ack).toBeGreaterThanOrEqual(0);
    expect(routed).toBeGreaterThan(ack);
    const shown = (await status(started.loaded.harness)) as unknown as {
      routing: { suggestionConfidence: number; defaultProject: string };
      sessions: { list: Array<{ projectId: string; route: { rule: string; detail: string } }> };
    };
    expect(shown.routing).toMatchObject({
      suggestionConfidence: 0.8,
      defaultProject: "proj_default",
    });
    expect(shown.sessions.list[0]).toMatchObject({
      projectId: "proj_api",
      route: { rule: "suggestion", detail: "acme/api at 0.90" },
    });
    const text = (await started.loaded.harness.behavior.runCli(["status"])).stdout;
    expect(text).toContain("Routing (first rule that picks a project wins):");
    expect(text).toContain("project proj_api (suggestion: acme/api at 0.90)");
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

test("r1 finding 4: a plan scoped to another turn is not the root turn's", () => {
  const from = { turnId: null, turnState: "none" as const, turnMessage: null, cursorSeq: 0 };
  const turnB = { kind: "turn" as const, turnId: "turn-B" };
  const events: EventRow[] = [
    { seq: 1, type: "turn/started", data: {}, scope: { kind: "turn", turnId: "turn-A" } },
    {
      ...planEvent(2, [{ step: "root plan", status: "active" }]),
      scope: { kind: "turn", turnId: "turn-A" },
    },
    { ...planEvent(3, [{ step: "turn B's plan" }]), scope: turnB },
    { seq: 4, type: "turn/plan/updated", data: { plan: [{ step: "legacy B" }] }, scope: turnB },
  ];
  const read = readPage(events, from, []);
  expect(read.plan).toEqual({ seq: 2, entries: [{ content: "root plan", status: "inProgress" }] });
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
    mirror,
    step: () => run(mirror.step(store.session("s")!)),
    plans: () =>
      linear
        .opsNamed("AgentSessionUpdate")
        .map((o) => (o.variables.input as { plan?: unknown }).plan)
        .filter((plan) => plan !== undefined),
  };
}

describe("the plan mirror", () => {
  test("shares the five page allowance across both replies in a step", async () => {
    const x = await planLanes();
    const turn = (start: number, answer: string) =>
      turnEvents(
        start,
        Array.from({ length: 398 }, (_, i) => ({
          seq: start + 1 + i,
          type: "item/completed",
          data: {
            item: {
              type: "commandExecution",
              id: String(start + i),
              status: "completed",
              command: "sample",
              exitCode: 0,
            },
          },
        })),
        answer,
      );
    const first = turn(1, "first");
    const next = turn(first.length + 1, "next");
    x.world.events.set("th", [...first, ...next]);
    x.store.notePump("s", Date.now());
    const replies = () => x.linear.of("s").filter((a) => a.content.type === "response");
    await x.step();
    expect(x.world.eventReads).toHaveLength(5);
    expect(replies()).toHaveLength(1);
    expect(x.store.session("s")!.mirrorDueAt).not.toBeNull();
    await x.step();
    expect(x.world.eventReads).toHaveLength(10);
    expect(replies()).toHaveLength(2);
    await x.step();
    expect(replies()).toHaveLength(2);
    expect(x.store.session("s")!.cursorSeq).toBe(first.length + next.length);
  });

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

  test("a newer plan read between a failure and its retry replaces it; the older never follows", async () => {
    const x = await planLanes({ fail: { AgentSessionUpdate: [{ status: 500 }] } });
    x.addPlan([{ step: "old" }]);
    await x.step();
    x.addPlan([{ step: "new" }]);
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    x.advance(PLAN_INTERVAL_MS);
    await x.step();
    const sent = x.linear
      .opsNamed("AgentSessionUpdate")
      .map((o) => (o.variables.input as { plan: Array<{ content: string }> }).plan[0]?.content);
    expect(sent).toEqual(["old", "new"]);
  });

  test("r1 finding 14: a session that ends releases what the mirror held for it", async () => {
    const x = await planLanes();
    x.addPlan([{ step: "one" }]);
    await x.step();
    expect(x.plans()).toHaveLength(1);
    expect(x.mirror.held()).toBeGreaterThan(0);
    x.mirror.onGone(x.store.session("s")!);
    await x.step();
    expect(x.store.session("s")!.state).toBe("ended");
    expect(x.mirror.held()).toBe(0);
  });
});
