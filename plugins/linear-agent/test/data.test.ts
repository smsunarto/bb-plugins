import { expect, test, vi } from "vite-plus/test";
import { loadPlugin, registerCleanups, seedInstall, T0, DAY_MS } from "./fixtures.ts";
import { DATA_LIMITS, MAX_QUERY_COST, RateGate } from "../src/server/rate-gate.ts";
import { agentLinear, createdEvent, startPlugin, waitFor } from "./session-fixtures.ts";
import { type DataInput, dataContract } from "../src/server/data-contract.ts";

const org = { organizationId: "org-1" };
const team = { ...org, teamId: crypto.randomUUID() };
const target = { ...team, issueId: crypto.randomUUID() };
const id = crypto.randomUUID();
const url = "https://bb.example.org/thread";
const assetUrl = "https://uploads.linear.app/org-1/xyz";
const body =
  "Final:  done\r\nVerdict: review passed at 1234567890abcdef\nTarget branch: main\nRemote: direct ship\n<!-- captain-adopt:x:y -->\n" +
  "abc ".repeat(6500) +
  "  \n";
const fields = {
  title: "Test",
  description: body,
  priority: 0,
  parentId: null,
  stateId: id,
  labelIds: [id],
  sortOrder: 0,
  dueDate: "2027-01-02",
};
const stamps = { createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const state = { position: 1, id, name: "Backlog", color: "red", type: "backlog" };
const issue = {
  id: target.issueId,
  team: { id: team.teamId },
  ...stamps,
  ...fields,
  state,
  identifier: "A-1",
  subIssueSortOrder: 2,
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  archivedAt: null,
  trashed: false,
  number: 1,
  url,
  parent: null,
};
const comment = {
  id,
  issueId: issue.id,
  body,
  ...stamps,
  user: null,
  botActor: { id: null, type: "oauthClient", name: "bot" },
  parentId: null,
  externalUser: null,
};
const attachment = { id, url, issue, ...stamps, title: "link", metadata: { bbVersion: 1 } };
const page = (...nodes: unknown[]) => ({
  nodes,
  pageInfo: { hasNextPage: false, endCursor: null },
});
const caller = { experimental_caller: { kind: "plugin", pluginId: "consumer" } } as const;
const access = { organization: { id: org.organizationId }, team: issue.team, issue };
const ok = (value: unknown) => ({ ok: true, value });
const write = (value: unknown) => ({ result: { success: true, value } });
const cleanups = registerCleanups();
function setup(...answers: unknown[]) {
  return configured({}, ...answers);
}
async function configured(settings: Record<string, string>, ...answers: unknown[]) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fetch = vi.fn(async (url, init) => {
    if (String(url) === "https://api.linear.app/graphql") {
      const op = JSON.parse(String(init.body));
      calls.push(op);
    }
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer instanceof Response
      ? answer
      : Response.json({ data: answer }, { headers: { "x-complexity": "10" } });
  });
  const { store, harness, clock } = await loadPlugin({ fetch, settings });
  cleanups.push(() => harness.lifecycle.dispose());
  seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);
  return {
    store,
    calls,
    clock,
    fetch,
    harness,
    call: <K extends keyof typeof dataContract>(name: K, input: DataInput<K>) =>
      harness.behavior.callRpc(name, input, caller),
  };
}
const get = { ...team, id: "A-1" };
const input = { ...target, id, url };
const samples = {
  dataStateMap: team,
  dataComment: { ...org, id },
  dataAttachment: { ...org, id },
  dataTeams: { ...org, first: 5 },
  dataStates: { ...team, first: 5 },
  dataIssue: get,
  dataIssues: {
    ...team,
    first: 10,
    after: "cursor",
    stateIds: [id],
    priority: 0,
    labelIds: [id],
    parentId: null,
    ids: [issue.id],
    since: stamps.updatedAt,
  },
  dataIssueCreate: { ...team, id: issue.id, fields },
  dataIssueUpdate: { ...target, fields },
  dataComments: target,
  dataCommentCreate: { ...target, id, body, createAsUser: "crew", displayIconUrl: url },
  dataAttachments: { ...target, first: 5 },
  dataAttachmentUpsert: { ...target, url, title: "link", metadata: attachment.metadata },
  dataAttachmentDelete: input,
  dataUpload: { ...team, filename: "file", contentType: "text/plain", base64: "YQ==" },
  dataDownload: { ...team, assetUrl },
  dataSubscribe: org,
} satisfies {
  [K in Exclude<keyof typeof dataContract, "dataWorkspaces" | "dataVersion">]: DataInput<K>;
};
test("upload uncertainty never returns an asset URL and download outages are retryable", async () => {
  const { call } = await setup(
    access,
    write({ assetUrl, uploadUrl: "https://storage.example.org/signed", headers: [] }),
    new Response(null, { status: 503 }),
    access,
    new Response(null, { status: 503 }),
  );
  expect(await call("dataUpload", samples.dataUpload)).toMatchObject({
    ok: false,
    code: "unknown_outcome",
    retryable: false,
  });
  expect(await call("dataDownload", samples.dataDownload)).toMatchObject({
    ok: false,
    code: "offline",
    retryable: true,
  });
});
test("a local refusal after token rotation leaves session acknowledgements available", async () => {
  const linear = agentLinear();
  const original = linear.fetch;
  let refreshed = false;
  linear.fetch = async (url, init) => {
    if (String(url).endsWith("/oauth/token")) {
      refreshed = true;
      return Response.json({
        access_token: "rotated",
        refresh_token: "replacement",
        expires_in: 86400,
      });
    }
    if (String(init?.body).includes("query DataRead"))
      return Response.json(
        {},
        {
          status: 401,
          headers: {
            "x-ratelimit-complexity-remaining": "99",
            "x-ratelimit-complexity-reset": String(Date.now() + 60000),
          },
        },
      );
    return original(url, init);
  };
  const started = await startPlugin({ linear });
  cleanups.push(started.stop);
  const { harness, store } = started.loaded;
  expect(await harness.behavior.callRpc("dataIssues", samples.dataIssues, caller)).toMatchObject({
    code: "rate_limited",
  });
  expect(refreshed).toBe(true);
  expect(store.meta("linear.blockedUntil:org-1")).toBeNull();
  await started.deliver(createdEvent(Date.now()));
  const [ack] = await waitFor(
    () => linear.activities,
    (rows) => rows.length > 0,
  );
  expect(ack).toMatchObject({
    agentSessionId: "session-1",
    content: { type: "thought", body: "Starting a bb thread on ENG-42." },
  });
});

test("plugin-only discovery exposes version and parsed routing without credentials or requests", async () => {
  const { call, harness, calls } = await configured({ projectMap: "acme:eng/bug=proj_api" });
  for (const name of ["dataVersion", "dataWorkspaces"] as const)
    expect(await harness.behavior.callRpc(name, {})).toMatchObject({ code: "missing_grant" });
  expect(await call("dataVersion", {})).toEqual(ok("1.1"));
  expect(await call("dataWorkspaces", {})).toEqual(
    ok({
      capabilities: ["delegate-id"],
      organizations: [
        {
          id: "org-1",
          name: "Acme",
          urlKey: "acme",
          appUserId: "app-user-1",
          scopes: ["read", "write", "app:assignable", "app:mentionable"],
        },
      ],
      projectMap: [{ workspace: "acme", team: "ENG", label: "bug", projectId: "proj_api" }],
    }),
  );
  expect(calls).toHaveLength(0);
});
const workflow = [
  "triage",
  "backlog",
  "unstarted",
  "started",
  "started",
  "completed",
  "canceled",
].map((type, i) => ({
  color: state.color,
  type,
  id: crypto.randomUUID(),
  position: i,
  name: i === 4 ? "Code REVIEW" : type,
}));
const workflowPage = (...rows: typeof workflow) => ({ ...access, result: page(...rows) });
test.each(["team", "state"])("conflicting %s UUID case variants fail closed", async (kind) => {
  const id = workflow[0]!.id;
  const stateMap = JSON.stringify(
    kind === "team"
      ? {
          [team.teamId]: { [id]: "backlog" },
          [team.teamId.toUpperCase()]: { [id]: "todo" },
        }
      : { [team.teamId]: { [id]: "backlog", [id.toUpperCase()]: "todo" } },
  );
  const { call } = await configured({ stateMap }, workflowPage(...workflow));
  expect(await call("dataStateMap", team)).toMatchObject({ code: "invalid_state_map" });
});

const preflight = { ...access, attachment };
const unknownOutcome = { ok: false, code: "unknown_outcome", retryable: false, retryAfterMs: null };
function partial(code: string, status = 200, message = "failed selection") {
  return Response.json(
    { data: write(null), errors: [{ message, extensions: { code } }] },
    { status },
  );
}
test("preflight authentication rejection still allows read-only token rotation", async () => {
  const { call, calls } = await setup(
    partial("AUTHENTICATION_ERROR"),
    Response.json({ access_token: "new", refresh_token: "next", expires_in: 86400 }),
    partial("AUTHENTICATION_ERROR"),
  );
  expect(await call("dataIssueCreate", samples.dataIssueCreate)).toMatchObject({
    code: "missing_grant",
  });
  expect(calls.map((c) => c.query.split(" ")[0])).toEqual(["query", "query"]);
});
test("token refresh failure between preflight and mutation is offline", async () => {
  const { call, clock, fetch } = await setup(new Error("refresh failed"));
  fetch.mockImplementationOnce(async () => {
    clock.now += DAY_MS;
    return Response.json({ data: access });
  });
  expect(await call("dataIssueCreate", samples.dataIssueCreate)).toMatchObject({
    code: "offline",
    retryable: true,
  });
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    "https://api.linear.app/graphql",
    "https://api.linear.app/oauth/token",
  ]);
});
test("invalid returned URLs and malformed results preserve uncertainty", async () => {
  const { call } = await setup(
    access,
    write({ assetUrl: url, uploadUrl: url, headers: [] }),
    access,
    write(null),
    preflight,
    { result: {} },
  );
  expect(await call("dataUpload", samples.dataUpload)).toEqual(unknownOutcome);
  expect(await call("dataIssueUpdate", samples.dataIssueUpdate)).toEqual(unknownOutcome);
  expect(await call("dataAttachmentDelete", input)).toEqual(unknownOutcome);
});

const probeArgs = ["data-probe", "--team", "bbtest", "--confirm-disposable", "BBTEST", "--json"];

async function probe(
  mode:
    | "delegate"
    | "over budget"
    | "success"
    | "no costs"
    | "stall"
    | "missing"
    | "lost"
    | "archive failure"
    | "partial",
  prior = 0,
  upstream: { requests?: number; points?: number } = {},
) {
  const clock = { now: T0 };
  const assignments: unknown[] = [];
  const readbacks: (typeof row.delegate)[] = [];
  const delegate = mode === "delegate" || mode === "over budget";
  let row = {
    ...issue,
    delegate: null as { id: string } | null,
    archivedAt: null as string | null,
  };
  const comments: (typeof comment)[] = [];
  const archived: string[] = [];
  function answer(
    query: string,
    v: {
      id: string;
      input: typeof issue & typeof comment;
      before?: string;
      teamId?: string;
      issueId?: string;
    },
  ) {
    const base = {
      organization: access.organization,
      team: v.teamId ? issue.team : undefined,
      t0: issue.team,
    };
    if (query.includes("result:teams("))
      return {
        ...base,
        result: page({
          ...issue.team,
          key: mode === "missing" ? "BBP" : "BBTEST",
          name: "test",
          color: null,
        }),
      };
    if (query.includes("workflowStates(")) return workflowPage(...workflow);
    if (query.startsWith("mutation")) return mutate(query, v);
    if (query.includes("result:comment("))
      return { ...base, result: { ...comments[0], issue: row } };
    if (query.includes("result:comments("))
      return { ...base, issue: row, result: commentPage(v.before) };
    if (query.includes("result:issues("))
      return { ...base, result: row.id === issue.id || row.archivedAt ? page() : page(row) };
    if (query.includes("result:issue(")) return { ...base, result: readIssue(v.id) };
    if (query.includes("result:attachments("))
      return v.issueId
        ? { ...base, issue: { ...row, result: page() } }
        : { ...base, result: page() };
    return v.issueId ? { ...base, issue: row } : base;
  }
  function readIssue(issueId: string) {
    if (issueId !== row.id) return null;
    if (delegate) readbacks.push(row.delegate);
    return row;
  }
  function commentPage(before?: string) {
    const more = comments.length > 100 && (!before || mode === "stall");
    return {
      nodes: more ? comments.slice(0, 100) : comments.slice(before ? 100 : 0),
      pageInfo: { hasPreviousPage: more, endCursor: "same" },
    };
  }
  function assign(input: object) {
    const delegateId = "delegateId" in input ? input.delegateId : undefined;
    assignments.push(delegateId);
    if (delegateId === null) {
      row.delegate = null;
      return;
    }
    if (delegateId !== id) throw Error();
    row.delegate = { id };
    const sessionId = crypto.randomUUID();
    store.appendEvent({
      ...org,
      deliveryId: sessionId,
      bodySha256: sessionId,
      agentSessionId: sessionId,
      type: "AgentSessionEvent",
      action: "created",
      webhookTimestamp: T0,
      receivedAt: T0,
      hookdeckEventId: null,
      hookdeckAttempt: null,
      payload: JSON.stringify({
        actor: { id, type: "app", name: "private" },
        agentSession: { id: sessionId, creatorId: null, issueId: row.id },
      }),
    });
  }
  function mutate(query: string, v: { input: typeof issue & typeof comment; id: string }) {
    if (query.includes("issueCreate(")) {
      row = { ...row, ...v.input };
      if (delegate) assign(v.input);
      if (mode === "lost") throw new Error("lost response");
      return write(row);
    }
    if (query.includes("issueUpdate(")) {
      if (delegate) assign(v.input);
      return write(row);
    }
    if (query.includes("issueArchive(")) {
      archived.push(v.id);
      row.archivedAt = stamps.createdAt;
      return { result: { success: mode !== "archive failure" } };
    }
    if (query.includes("commentCreate(")) {
      if (mode === "partial" && comments.length === 2) return { result: { success: false } };
      const c = {
        ...comment,
        id: crypto.randomUUID(),
        issueId: row.id,
        body: v.input.body.trimEnd(),
        createdAt: new Date(clock.now).toISOString(),
      };
      comments.push(c);
      return write(c);
    }
    throw new Error("unexpected mutation");
  }
  const fetch = vi.fn(async (_url, init) => {
    clock.now += 1100;
    const { query, variables } = JSON.parse(String(init.body));
    const data = answer(query, variables);
    const sent = fetch.mock.calls.length;
    return Response.json(
      { data },
      {
        headers:
          mode === "no costs" || query.includes("workflowStates")
            ? {}
            : {
                "x-complexity":
                  query.includes("result:issues(") && variables.first === 100
                    ? mode === "delegate"
                      ? "5000"
                      : "5010"
                    : "15",
                "x-ratelimit-requests-remaining": String(
                  upstream.requests === undefined ? 4999 : upstream.requests - sent,
                ),
                "x-ratelimit-requests-reset": String(T0 + 3600000),
                "x-ratelimit-complexity-remaining": String(
                  upstream.points === undefined ? 1200000 : upstream.points - sent * 10000,
                ),
                "x-ratelimit-complexity-reset": String(T0 + 3600000),
                "x-ratelimit-endpoint-requests-remaining": "300",
                "x-unrelated": "private",
              },
      },
    );
  });
  const { store, harness } = await loadPlugin({ clock, fetch });
  cleanups.push(() => harness.lifecycle.dispose());
  seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);
  for (let i = 0; i < prior; i++)
    await harness.behavior.callRpc("dataTeams", samples.dataTeams, caller);
  if (delegate) {
    store.putInstallation({ ...store.installation(org.organizationId)!, appUserId: id }, T0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  }
  const run = harness.behavior.runCli(
    delegate
      ? [...probeArgs, "--delegate"]
      : mode === "archive failure"
        ? [...probeArgs, "--comments", "1"]
        : probeArgs,
  );
  if (delegate) {
    try {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(assignments).toEqual([id]);
      expect(archived).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(assignments).toEqual([id, null, id]);
      expect(readbacks).toEqual([{ id }, null, { id }]);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(archived).toEqual([]);
      expect(assignments).toEqual([id, null, id]);
      await vi.advanceTimersByTimeAsync(1);
      expect(assignments).toEqual([id, null, id]);
    } finally {
      vi.useRealTimers();
    }
  }
  const result = await run;
  expect(result.stdout).not.toContain("private");
  return { report: JSON.parse(result.stdout), archived, row, fetch, exit: result.exitCode };
}

test.each(["delegate", "over budget"] as const)(
  "delegate probe observes both writes and archives even on complexity failure: %s",
  async (mode) => {
    const { report, archived, row, exit } = await probe(mode);
    expect(report.observations).toMatchObject([
      {
        phase: "create",
        count: 1,
        sessions: 0,
        events: [
          { action: "created", actorId: id, actorType: "app", creatorId: null, outcome: null },
        ],
      },
      { phase: "reassign", count: 2, sessions: 0 },
    ]);
    expect(archived).toEqual([row.id]);
    expect(exit).toBe(mode === "delegate" ? 0 : 1);
    expect(report.issues100Over5000).toBe(mode !== "delegate");
  },
);
test("data-probe measures the actual v1.1 reads, writes and backward pages", async () => {
  const { report, archived, row, exit } = await probe("success");
  expect(report.error).toBeNull();
  expect(exit).toBe(0);
  expect(archived).toEqual([row.id]);
  expect(report.issues100Over5000).toBe(true);
  expect(
    report.calls.filter((c: { call: string }) => c.call.startsWith("dataIssue.")),
  ).toHaveLength(3);
  expect(report.calls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        call: "dataIssues.first100",
        "x-complexity": "5010",
        "x-ratelimit-requests-remaining": "4999",
        "x-ratelimit-complexity-remaining": "1200000",
        "x-ratelimit-endpoint-requests-remaining": "300",
      }),
      expect.objectContaining({
        call: "dataStateMap",
        complexityPresent: false,
        "x-complexity": null,
      }),
      ...[
        "dataIssues.first50",
        "dataAttachments.issue",
        "dataAttachments.urlPrefix",
        "dataIssueCreate",
        "dataIssueUpdate",
        "dataCommentCreate",
        "dataComments",
      ].map((call) => expect.objectContaining({ call, "x-complexity": "15" })),
    ]),
  );
  const actor = {
    appUserId: "app-user-1",
    user: null,
    botActor: comment.botActor,
    externalUser: null,
    userIsApp: false,
    hasBotActor: true,
  };
  expect(report.authorship).toEqual({ dataComment: actor, dataComments: actor });
  expect(report.markdown).toMatchObject({
    issue: { equal: true },
    comment: { equal: false, diff: expect.stringContaining("-<!-- bb:marker -->") },
  });
  expect(report.reads.missing).toMatchObject({
    dataIssue: { ok: false, code: "rejected" },
    dataIssues: ok(page()),
  });
  expect(report.reads.fresh.dataIssue.value.archivedAt).toBeNull();
  expect(report.reads.archived).toMatchObject({
    dataIssue: ok({ archivedAt: stamps.createdAt }),
    dataIssues: ok(page()),
  });
  expect(report.pagination).toEqual({
    createdCount: 105,
    pagesFetched: 2,
    uniqueReturnedCount: 105,
    duplicates: [],
    missingNumbers: [],
    orderedAsc: true,
    stalled: false,
    error: null,
  });
});
test("data-probe reports repeated endCursor and still archives", async () => {
  const { report, archived, row } = await probe("stall");
  expect(report.pagination).toMatchObject({
    stalled: true,
    error: "rejected",
    pagesFetched: 1,
    missingNumbers: [100, 101, 102, 103, 104, 105],
  });
  expect(archived).toEqual([row.id]);
});
test("data-probe reports cleanup failure and honors the comment count", async () => {
  const { report, exit } = await probe("archive failure");
  expect(report.pagination.createdCount).toBe(1);
  expect(report.cleanup[0]).toMatchObject({ archived: false, error: "rejected" });
  expect(exit).toBe(1);
});
test.each([{ requests: 40 }, { points: 310000 }])(
  "upstream quota %j preserves list and cleanup calls",
  async (limits) => {
    const { report, archived, row } = await probe("success", 0, limits);
    expect(report.pagination.error).toContain("budget");
    expect(report.pagination.createdCount).toBeGreaterThan(0);
    expect(report.pagination.createdCount).toBeLessThan(105);
    expect(report.pagination).toMatchObject({ pagesFetched: 1, missingNumbers: [] });
    expect(archived).toEqual([row.id]);
    expect(report.cleanup[0].archived).toBe(true);
    expect(report.reads.archived.dataIssue.ok).toBe(true);
  },
);
test("short upstream 429 and background local refusal never wait", async () => {
  const { call, calls } = await setup(
    new Response(null, { status: 429, headers: { "retry-after": "1" } }),
  );
  using spy = vi.spyOn(RateGate.prototype, "admitData");
  expect(await call("dataIssue", get)).toMatchObject({ code: "rate_limited" });
  expect(await call("dataIssues", { ...samples.dataIssues, background: true })).toMatchObject({
    code: "rate_limited",
  });
  expect(spy).toHaveBeenCalledTimes(2);
  expect(calls).toHaveLength(1);
});

test("definite failure cancels suppression, ambiguous retry preserves it", async () => {
  const { store, call } = await setup(
    access,
    { result: { success: false } },
    access,
    new Error("lost"),
    access,
    { result: { success: false } },
  );
  store.putInstallation({ ...store.installation(org.organizationId)!, appUserId: id }, T0);
  const update = () => call("dataIssueUpdate", { ...target, fields: { delegateId: id } });
  expect(await update()).toMatchObject({ code: "rejected" });
  expect(store.selfDelegated(org.organizationId, issue.id, T0)).toBe(false);
  expect(await update()).toMatchObject({ code: "unknown_outcome" });
  expect(await update()).toMatchObject({ code: "rejected" });
  expect(store.selfDelegated(org.organizationId, issue.id, T0)).toBe(true);
});

test.each([true, false])(
  "only failure before response reduces maximum complexity (abort %s)",
  async (abort) => {
    const { call, calls } = await setup(
      abort ? new DOMException("timeout", "AbortError") : new Response("bad json"),
    );
    const gate = new RateGate({ load: () => null, save: () => {} });
    const admit = gate.admitData.bind(gate);
    // Leave room for one maximum request plus a 500 point fallback.
    const before = DATA_LIMITS.background.points / MAX_QUERY_COST - 1;
    for (let n = 0; n < before; n++) {
      const record = admit(org.organizationId, T0 - (before - n) * 1000, true);
      if (typeof record === "number") throw Error();
      record(new Headers({ "x-complexity": n === 0 ? "9500" : "10000" }));
    }
    using spy = vi.spyOn(RateGate.prototype, "admitData").mockImplementation(admit);
    expect(await call("dataIssue", get)).toMatchObject({ ok: false });
    expect(calls).toHaveLength(1);
    expect(spy).toHaveBeenCalledOnce();
    expect(typeof admit(org.organizationId, T0 + 1000, true)).toBe(abort ? "function" : "number");
  },
);
