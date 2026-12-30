import { expect, test, vi } from "vite-plus/test";
import { loadPlugin, registerCleanups, seedInstall, T0, DAY_MS } from "./fixtures.ts";
import {
  BURST,
  DATA_LIMITS,
  MAX_QUERY_COST,
  STREAM_RESERVE,
  RateGate,
} from "../src/server/rate-gate.ts";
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
test.each(
  (Object.keys(samples) as (keyof typeof samples)[]).filter((name) => name !== "dataSubscribe"),
)("%s refuses missing grant", async (name) => {
  const { call, calls } = await setup({ organization: { id: "other" } });
  expect(await call(name, samples[name])).toMatchObject({ ok: false, code: "missing_grant" });
  expect(calls).toHaveLength(1);
});
test("SDK clients and unknown installations never contact Linear", async () => {
  const { call, harness, calls } = await setup();
  expect(await harness.behavior.callRpc("dataIssue", get)).toMatchObject({ code: "missing_grant" });
  expect(await call("dataIssue", { ...get, organizationId: "other" })).toMatchObject({
    code: "uninstalled",
  });
  expect(calls).toHaveLength(0);
});
test("workspace, workflow, identifier and cursor filters", async () => {
  const teams = page({ id: team.teamId, key: "A", name: "Team", color: null });
  const { call, calls } = await setup(
    { organization: access.organization, result: teams },
    { ...access, result: page(state) },
    { ...access, result: issue },
    { ...access, result: page(issue) },
  );
  expect(await call("dataTeams", samples.dataTeams)).toEqual(ok(teams));
  expect(await call("dataStates", samples.dataStates)).toEqual(ok(page(state)));
  expect(await call("dataIssue", get)).toMatchObject(ok({ description: body }));
  expect(await call("dataIssues", samples.dataIssues)).toMatchObject(
    ok({ nodes: [{ id: issue.id }] }),
  );
  expect(calls[3]?.variables).toMatchObject({
    after: "cursor",
    first: 10,
    filter: {
      priority: { eq: 0 },
      team: { id: { eq: team.teamId } },
      state: { id: { in: [id] } },
      labels: { some: { id: { in: [id] } } },
      parent: { null: true },
      id: { in: [issue.id] },
      updatedAt: { gte: stamps.updatedAt },
    },
  });
});
test("create, update and attributed comment preserve exact wire text", async () => {
  const { call, calls } = await setup(
    access,
    write(issue),
    access,
    write(issue),
    access,
    write(comment),
  );
  for (const name of ["dataIssueCreate", "dataIssueUpdate"] as const)
    expect(await call(name, samples[name])).toMatchObject(ok({ description: body }));
  expect(await call("dataCommentCreate", samples.dataCommentCreate)).toEqual(ok(comment));
  for (const index of [1, 3])
    expect(calls[index]?.query).toMatch(/value:issue\{[^]*?\bdescription\b/);
  expect(calls[5]?.query).toMatch(/value:comment\{[^]*?\bbody\b/);
  expect(calls[1]?.variables.input).toEqual({
    ...fields,
    id: issue.id,
    teamId: team.teamId,
    preserveSortOrderOnCreate: true,
  });
  expect(calls[3]?.variables.input).toEqual(fields);
  expect(calls[5]?.variables.input).toEqual({
    issueId: issue.id,
    body,
    id,
    createAsUser: "crew",
    displayIconUrl: url,
  });
});
test("label deltas preserve unrelated labels and cannot accompany a replacement", async () => {
  const { call, calls } = await setup(access, write(issue));
  const delta = { addedLabelIds: [id], removedLabelIds: [crypto.randomUUID()] };
  expect(await call("dataIssueUpdate", { ...target, fields: delta })).toMatchObject({ ok: true });
  expect(calls[1]?.variables.input).toEqual(delta);
  for (const change of [{ addedLabelIds: [] }, { removedLabelIds: [id] }]) {
    expect(
      dataContract.dataIssueUpdate.input.safeParse({
        ...target,
        fields: { labelIds: [], ...change },
      }).success,
    ).toBe(false);
  }
});
test("1901 comments resume after throttling with UUID ties across page boundaries", async () => {
  const rows = Array.from({ length: 1901 }, (_, n) => ({
    ...comment,
    id: crypto.randomUUID(),
    body: String(n),
    createdAt: new Date(T0 + 1000 * Math.floor(n / 3)).toISOString(),
  }));
  const pages = Array.from({ length: 20 }, (_, n) => ({
    ...access,
    result: {
      nodes: rows.slice(100 * n, 100 * n + 100).reverse(),
      pageInfo: { hasPreviousPage: n < 19, endCursor: String(n + 1) },
    },
  }));
  const prime = BURST - STREAM_RESERVE - 19;
  const { call, clock, calls } = await setup(
    ...Array.from({ length: prime }, () => ({ ...access, result: page() })),
    ...pages,
  );
  for (let n = 0; n < prime; n++) await call("dataIssues", samples.dataIssues);
  calls.splice(0, prime - 1);
  const received = [];
  let continuation: string | undefined;
  for (let n = 0; n < 20; n++) {
    const input = { ...target, continuation, background: true };
    if (n === 19) {
      expect(await call("dataComments", input)).toMatchObject({ code: "rate_limited" });
      clock.now += 1000;
    }
    const response = dataContract.dataComments.output.parse(await call("dataComments", input));
    if (!response.ok) throw new Error(response.code);
    received.push(...response.value.nodes);
    continuation = response.value.continuation ?? undefined;
    expect(calls[n + 1]?.variables.before).toBe(n ? String(n) : undefined);
    expect(calls[n + 1]?.query).toContain("comments(last:100,before:$before");
  }
  expect(continuation).toBeUndefined();
  expect(received).toEqual(
    rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
  );
});
test("issue attachments, workspace prefix, upsert and guarded deletion", async () => {
  const result = page(attachment);
  const { call } = await setup(
    { ...access, issue: { ...issue, result } },
    {
      organization: access.organization,
      t0: issue.team,
      result: page(attachment, { ...attachment, issue: { id, team: { id } } }),
    },
    access,
    write(attachment),
    { ...access, attachment },
    write(null),
    { ...access, attachment },
  );
  for (const p of [
    samples.dataAttachments,
    { ...org, teamIds: [team.teamId], first: 10, urlPrefix: url },
  ])
    expect(await call("dataAttachments", p)).toMatchObject(ok(resultWithoutIssue()));
  function resultWithoutIssue() {
    return page({ ...attachment, issue: { id: issue.id, team: issue.team } });
  }
  expect(await call("dataAttachmentUpsert", samples.dataAttachmentUpsert)).toMatchObject(
    ok({ id }),
  );
  expect(await call("dataAttachmentDelete", input)).toEqual(ok(true));
  expect(await call("dataAttachmentDelete", { ...input, url: "other" })).toMatchObject({
    code: "missing_grant",
  });
});
test("signed PUT and authenticated download reject foreign origins and redirects", async () => {
  const { call, fetch } = await setup(
    access,
    write({
      assetUrl,
      uploadUrl: "https://storage.example.org/signed",
      headers: [{ key: "x-test", value: "yes" }],
    }),
    new Response(),
    access,
    new Response("a"),
    access,
    Response.redirect(url),
  );
  expect(await call("dataUpload", samples.dataUpload)).toEqual(ok(assetUrl));
  const put = fetch.mock.calls[2]?.[1];
  expect(put.method).toBe("PUT");
  expect(put.headers.get("x-test")).toBe("yes");
  expect(put.headers.has("authorization")).toBe(false);
  expect(put.body.toString()).toBe("a");
  expect(await call("dataDownload", samples.dataDownload)).toEqual(ok("YQ=="));
  expect(fetch.mock.calls[4]?.[1]).toMatchObject({
    redirect: "error",
    headers: { authorization: "Bearer access-0" },
  });
  expect(await call("dataDownload", samples.dataDownload)).toMatchObject({ ok: false });
  expect(await call("dataDownload", { ...team, assetUrl: url })).toMatchObject({ code: "invalid" });
  expect(fetch).toHaveBeenCalledTimes(7);
});
test("network loss before and after send, rejected write and moved issue", async () => {
  const { call, calls } = await setup(
    new Error(),
    access,
    new Error(),
    access,
    { result: { success: false } },
    { ...access, issue: { ...issue, team: { id } } },
  );
  expect(await call("dataIssue", get)).toMatchObject({ code: "offline", retryable: true });
  for (const code of ["unknown_outcome", "rejected", "wrong_team"])
    expect(await call("dataIssueUpdate", samples.dataIssueUpdate)).toMatchObject({
      code,
      retryable: false,
    });
  expect(calls).toHaveLength(6);
});
test.each([429, 200])("rate limited %i blocks next read without retries", async (status) => {
  const { call, calls } = await setup(
    Response.json(
      { errors: [{ message: "slow", extensions: { code: "RATELIMITED" } }] },
      { status },
    ),
  );
  for (let i = 0; i < 2; i++)
    expect(await call("dataIssue", get)).toMatchObject({ code: "rate_limited", retryable: true });
  expect(calls).toHaveLength(1);
});
test("bulk pages yield to interactive calls", async () => {
  const { call } = await setup(
    ...Array.from({ length: BURST - STREAM_RESERVE }, () => ({ ...access, result: page() })),
    { ...access, result: issue },
  );
  for (let i = 0; i < BURST - STREAM_RESERVE; i++)
    expect(await call("dataIssues", { ...samples.dataIssues, background: true })).toEqual(
      ok(page()),
    );
  expect(await call("dataIssues", { ...samples.dataIssues, background: true })).toMatchObject({
    code: "rate_limited",
  });
  expect(await call("dataIssue", get)).toMatchObject({ ok: true });
});

test("data caps count the whole installation while session capacity stays available", () => {
  const gate = new RateGate({ load: () => null, save: () => {} });
  const headers = new Headers({ "x-complexity": "1" });
  const { requests, points } = DATA_LIMITS.foreground;
  for (let i = 0; i < requests; i++) {
    const record = gate.admitData("org", i * 500, false);
    if (typeof record === "number") throw new Error("unexpected denial");
    record(headers);
  }
  const end = requests * 500;
  expect(gate.admitData("org", end, false)).toBe(3600000 - end);
  expect(gate.take("org", end)).toBe(0);
  expect(typeof gate.admitData("org", 3600000, false)).toBe("function");
  const costliest = points / MAX_QUERY_COST;
  const running = Array.from({ length: costliest }, (_, i) =>
    gate.admitData("other", i * 1000, false),
  );
  const full = costliest * 1000;
  // Running calls may cost less than the most they are held at.
  expect(gate.admitData("other", full, false)).toBe(1000);
  for (const settle of running) {
    if (typeof settle === "number") throw new Error("unexpected denial");
    settle(new Headers({ "x-complexity": String(MAX_QUERY_COST) }));
  }
  expect(gate.admitData("other", full, false)).toBe(3600000 - full);
});
test("reported complexity exhaustion defers data reads", async () => {
  const { call, calls } = await setup(
    Response.json(
      { data: { ...access, result: issue } },
      {
        headers: {
          "x-ratelimit-complexity-remaining": "99",
          "x-ratelimit-complexity-reset": String(T0 + 60000),
        },
      },
    ),
  );
  expect(await call("dataIssue", get)).toMatchObject({ ok: true });
  expect(await call("dataIssue", get)).toMatchObject({ code: "rate_limited", retryAfterMs: 60000 });
  expect(calls).toHaveLength(1);
});

test("GraphQL grant refusal prevents mutation even with a generic message", async () => {
  const { call, calls } = await setup(
    Response.json({ errors: [{ message: "denied", extensions: { code: "FORBIDDEN" } }] }),
  );
  expect(await call("dataIssueUpdate", samples.dataIssueUpdate)).toMatchObject({
    code: "missing_grant",
  });
  expect(calls).toHaveLength(1);
});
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
test("endpoint resets do not stop unrelated data operations", async () => {
  const { call, calls, clock } = await setup(
    Response.json(
      { data: { ...access, result: page() } },
      {
        headers: {
          "x-ratelimit-endpoint-requests-remaining": "0",
          "x-ratelimit-endpoint-requests-reset": String(T0 + 60000),
        },
      },
    ),
    { ...access, result: issue },
    { ...access, result: page() },
  );
  expect(await call("dataIssues", samples.dataIssues)).toEqual(ok(page()));
  expect(await call("dataIssues", samples.dataIssues)).toMatchObject({
    code: "rate_limited",
    retryAfterMs: 60000,
  });
  expect(await call("dataIssue", get)).toMatchObject({ ok: true });
  clock.now += 60000;
  expect(await call("dataIssues", samples.dataIssues)).toEqual(ok(page()));
  expect(calls).toHaveLength(3);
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
test("single reads prove issue ownership and preserve bot identity", async () => {
  const owner = { id: issue.id, team: issue.team };
  const row = { ...comment, issue: owner, botActor: { ...comment.botActor, id: "bot-id" } };
  const response = (result: unknown) => ({ organization: access.organization, result });
  const { call, calls } = await setup(
    response(row),
    response(attachment),
    response({ ...row, issue: null }),
    response({ ...attachment, id: issue.id }),
  );
  expect(await call("dataComment", samples.dataComment)).toEqual(ok(row));
  expect(await call("dataAttachment", samples.dataAttachment)).toEqual(
    ok({ ...attachment, issue: owner }),
  );
  const actor = calls[0]?.query.match(/\bbotActor\s*\{([^{}]*)\}/)?.[1];
  expect(actor?.split(/[\s,]+/)).toEqual(expect.arrayContaining(["id", "name", "type"]));
  for (const name of ["dataComment", "dataAttachment"] as const)
    expect(await call(name, samples[name])).toMatchObject({ code: "missing_grant" });
});
test("issue reads select ordering, lifecycle and workflow position and distinguish moves", async () => {
  const { call, calls } = await setup(
    { ...access, result: issue },
    { ...access, result: { ...issue, team: { id } } },
  );
  const { subIssueSortOrder, startedAt, completedAt, canceledAt, archivedAt, trashed } = issue;
  const extra = { subIssueSortOrder, startedAt, completedAt, canceledAt, archivedAt, trashed };
  expect(await call("dataIssue", get)).toMatchObject(ok({ ...extra, state }));
  for (const field of [...Object.keys(extra), "position"]) expect(calls[0]?.query).toContain(field);
  expect(await call("dataIssue", get)).toMatchObject({ code: "wrong_team" });
});
test("one prefix scan checks all requested grants, filters other teams and preserves cursor", async () => {
  const input = { ...org, teamIds: [team.teamId, id], urlPrefix: url, first: 10 };
  const second = { ...attachment, id: issue.id, issue: { id, team: { id } } };
  const result = page(attachment, second, { ...attachment, issue: { id, team: { id: "other" } } });
  result.pageInfo.hasNextPage = true;
  const data = {
    organization: access.organization,
    t0: issue.team,
    t1: { id },
    result: { ...result, pageInfo: { hasNextPage: true, endCursor: "next" } },
  };
  const { call, calls } = await setup(data, { ...data, t1: null });
  expect(await call("dataAttachments", input)).toMatchObject(
    ok({ nodes: [{ id }, { id: issue.id }], pageInfo: data.result.pageInfo }),
  );
  expect(calls[0]?.variables).toMatchObject({ t0: team.teamId, t1: id });
  expect(await call("dataAttachments", input)).toMatchObject({ code: "missing_grant" });
});
test("renewal preserves epoch and reload signals a feed gap", async () => {
  const grant = { organization: access.organization };
  const first = await setup(grant, grant);
  const epoch = await first.call("dataSubscribe", org);
  expect(epoch).toMatchObject(ok({ feedEpoch: expect.any(String) }));
  expect(await first.call("dataSubscribe", org)).toEqual(epoch);
  await cleanups.pop()?.();
  const next = await setup(grant);
  const renewed = await next.call("dataSubscribe", org);
  expect(renewed).toMatchObject(ok({ feedEpoch: expect.any(String) }));
  expect(renewed).not.toEqual(epoch);
});
test.each([
  [DATA_LIMITS.background.requests, 1],
  [DATA_LIMITS.background.points / MAX_QUERY_COST, MAX_QUERY_COST],
])("background ceiling at %i leaves interactive headroom", (count, cost) => {
  const gate = new RateGate({ load: () => null, save: () => {} });
  for (let n = 0; n < count; n++) {
    const record = gate.admitData("org", n * 500, true);
    if (typeof record === "number") throw new Error("denied early");
    record(new Headers({ "x-complexity": String(cost) }));
  }
  expect(gate.admitData("org", count * 500, true)).toBe(3600000 - count * 500);
  expect(typeof gate.admitData("org", count * 500, false)).toBe("function");
});
test("10 MiB raw fits but one extra byte fails before grant or upload", async () => {
  const { call, calls } = await setup(
    access,
    write({ assetUrl, uploadUrl: "https://storage.example.org/signed", headers: [] }),
    new Response(),
  );
  const upload = (size: number) =>
    call("dataUpload", { ...samples.dataUpload, base64: Buffer.alloc(size).toString("base64") });
  expect(await upload(10485761)).toMatchObject({ code: "invalid" });
  expect(calls).toHaveLength(0);
  expect(await upload(10485760)).toEqual(ok(assetUrl));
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
test("workflow destinations use lowest position across pages with order-independent revision", async () => {
  const { call } = await setup(
    {
      ...access,
      result: { nodes: workflow.slice(1), pageInfo: { hasNextPage: true, endCursor: "more" } },
    },
    workflowPage(...workflow.slice(0, 1)),
    workflowPage(...workflow),
  );
  const map = await call("dataStateMap", team);
  expect(map).toMatchObject(
    ok({
      mapRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      destinations: {
        backlog: workflow[0]?.id,
        todo: workflow[2]?.id,
        in_progress: workflow[3]?.id,
        in_review: workflow[4]?.id,
        done: workflow[5]?.id,
        canceled: workflow[6]?.id,
      },
    }),
  );
  expect(await call("dataStateMap", team)).toEqual(map);
});
test.each(["none", "multiple", "missing status"])("reject ambiguous workflow: %s", async (kind) => {
  const rows = workflow.map((s) =>
    s.type === "started" && kind !== "missing status"
      ? { ...s, name: kind === "none" ? "Preview" : "Review" }
      : s,
  );
  const { call } = await setup(
    workflowPage(...(kind === "missing status" ? rows.slice(1, -1) : rows)),
  );
  expect(await call("dataStateMap", team)).toMatchObject({ code: "invalid_state_map" });
});
test("team override reclassifies states and changes revision", async () => {
  const progress = workflow[3]!,
    review = workflow[4]!;
  const normal = await setup(workflowPage(...workflow));
  const custom = await configured(
    {
      stateMap: JSON.stringify({
        [team.teamId]: { [progress.id]: "in_review", [review.id]: "in_progress" },
      }),
    },
    workflowPage(...workflow),
  );
  const map = dataContract.dataStateMap.output.parse(await custom.call("dataStateMap", team));
  if (!map.ok) throw new Error(map.code);
  expect(map.value.destinations.in_review).toBe(progress.id);
  expect(await normal.call("dataStateMap", team)).not.toMatchObject(
    ok({ mapRevision: map.value.mapRevision }),
  );
});

test("UUID case does not change overrides, destinations or revision", async () => {
  const progress = workflow[3]!,
    review = workflow[4]!;
  const run = async (upper: boolean) => {
    const key = (id: string) => (upper ? id.toUpperCase() : id);
    const stateMap = JSON.stringify({
      [key(team.teamId)]: { [key(progress.id)]: "in_review", [key(review.id)]: "in_progress" },
    });
    const rows = structuredClone(workflow);
    if (!upper) for (const row of rows) Object.assign(row, { id: row.id.toUpperCase() });
    const { call } = await configured({ stateMap }, workflowPage(...rows));
    return call("dataStateMap", {
      ...team,
      teamId: upper ? team.teamId : team.teamId.toUpperCase(),
    });
  };
  const map = await run(true);
  expect(map).toMatchObject(
    ok({ destinations: { in_review: progress.id, in_progress: review.id } }),
  );
  expect(await run(false)).toEqual(map);
});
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

test("mixed-case issue read normalizes before installation lookup and ownership checks", async () => {
  const organizationId = crypto.randomUUID();
  const upperTeam = { id: team.teamId.toUpperCase() };
  const { call, calls, store } = await setup({
    organization: { id: organizationId.toUpperCase() },
    team: upperTeam,
    result: { ...issue, team: upperTeam },
  });
  store.putInstallation({ ...store.installation(org.organizationId)!, organizationId }, T0);
  expect(
    await call("dataIssue", {
      organizationId: organizationId.toUpperCase(),
      teamId: upperTeam.id,
      id: issue.id.toUpperCase(),
    }),
  ).toMatchObject(ok({ id: issue.id, team: issue.team }));
  expect(calls[0]?.variables).toMatchObject({ id: issue.id, teamId: team.teamId });
});
test("mixed-case create sends canonical UUIDs once and recognizes the created issue", async () => {
  const upper = id.toUpperCase();
  const upperTeam = { id: team.teamId.toUpperCase() };
  const { call, calls } = await setup(
    { ...access, parent: { id: upper, team: upperTeam } },
    write({ ...issue, id: issue.id.toUpperCase(), team: upperTeam }),
  );
  expect(
    await call("dataIssueCreate", {
      ...org,
      teamId: upperTeam.id,
      id: issue.id.toUpperCase(),
      fields: { title: upper, stateId: upper, parentId: upper, labelIds: [upper] },
    }),
  ).toMatchObject(ok({ id: issue.id, team: issue.team }));
  expect(calls).toHaveLength(2);
  expect(calls[0]?.variables).toMatchObject({ teamId: team.teamId, parentId: id });
  expect(calls[1]?.variables.input).toEqual({
    teamId: team.teamId,
    id: issue.id,
    title: upper,
    stateId: id,
    parentId: id,
    labelIds: [id],
  });
});
test("filter and edit UUIDs normalize without changing opaque keys or cursors", () => {
  const upper = id.toUpperCase();
  const scope = { organizationId: "Acme", teamId: upper };
  expect(dataContract.dataIssue.input.parse({ ...scope, id: "ENG-1" })).toEqual({
    ...scope,
    teamId: id,
    id: "ENG-1",
  });
  expect(
    dataContract.dataIssues.input.parse({
      ...scope,
      ids: [upper],
      stateIds: [upper],
      labelIds: [upper],
      after: upper,
    }),
  ).toMatchObject({ ids: [id], stateIds: [id], labelIds: [id], after: upper });
  expect(
    dataContract.dataAttachments.input.parse({ ...org, teamIds: [upper], urlPrefix: url }),
  ).toMatchObject({ teamIds: [id] });
  expect(
    dataContract.dataIssueUpdate.input.parse({
      ...scope,
      issueId: upper,
      fields: { addedLabelIds: [upper], removedLabelIds: [upper] },
    }),
  ).toMatchObject({ issueId: id, fields: { addedLabelIds: [id], removedLabelIds: [id] } });
});

test("uppercase team input accepts lowercase Linear ownership on read and create", async () => {
  const { call, calls } = await setup({ ...access, result: issue }, access, write(issue));
  const teamId = team.teamId.toUpperCase();
  expect(await call("dataIssue", { ...get, teamId })).toMatchObject(
    ok({ id: issue.id, team: issue.team }),
  );
  expect(await call("dataIssueCreate", { ...samples.dataIssueCreate, teamId })).toMatchObject(
    ok({ id: issue.id, team: issue.team }),
  );
  expect(calls).toHaveLength(3);
});

const writes = [
  "dataIssueCreate",
  "dataIssueUpdate",
  "dataCommentCreate",
  "dataAttachmentUpsert",
  "dataAttachmentDelete",
  "dataUpload",
] as const;
const preflight = { ...access, attachment };
const unknownOutcome = { ok: false, code: "unknown_outcome", retryable: false, retryAfterMs: null };
function partial(code: string, status = 200, message = "failed selection") {
  return Response.json(
    { data: write(null), errors: [{ message, extensions: { code } }] },
    { status },
  );
}
test.each(writes)(
  "%s distinguishes grant refusals from failed mutation selections",
  async (name) => {
    for (const response of [
      partial("FORBIDDEN"),
      partial("OTHER", 403),
      partial("OTHER", 200, "entity not found"),
      partial("PERMISSION_DENIED"),
      partial("AUTHORIZATION_ERROR"),
    ]) {
      const { call, calls } = await setup(response.clone(), preflight, response);
      expect(await call(name, samples[name])).toMatchObject({ code: "missing_grant" });
      expect(calls).toHaveLength(1);
      expect(await call(name, samples[name])).toEqual(unknownOutcome);
      expect(calls.map((c) => c.query.split(" ")[0])).toEqual(["query", "query", "mutation"]);
    }
  },
);
test.each(writes)("%s trusts only an error-free negative acknowledgement", async (name) => {
  const negative = { result: { success: false } };
  const { call } = await setup(
    preflight,
    negative,
    preflight,
    Response.json({ data: negative, errors: [{ message: "failed" }] }),
  );
  expect(await call(name, samples[name])).toMatchObject({ code: "rejected" });
  expect(await call(name, samples[name])).toEqual(unknownOutcome);
});
test.each([400, 500, 401, 429, 200])(
  "HTTP %i after mutation dispatch never permits retry",
  async (status) => {
    const { call, fetch } = await setup(access, new Response("bad response", { status }));
    expect(await call("dataIssueCreate", samples.dataIssueCreate)).toEqual(unknownOutcome);
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);
test.each(["AUTHENTICATION_ERROR", "RATELIMITED"])(
  "partial %s does not replay the mutation",
  async (code) => {
    const { call, fetch } = await setup(access, partial(code));
    expect(await call("dataIssueCreate", samples.dataIssueCreate)).toEqual(unknownOutcome);
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);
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
test("local rate gate stops the mutation before dispatch", async () => {
  const { call, calls } = await setup(
    Response.json(
      { data: access },
      {
        headers: {
          "x-ratelimit-requests-remaining": "0",
          "x-ratelimit-requests-reset": String(T0 + 60000),
        },
      },
    ),
  );
  expect(await call("dataIssueCreate", samples.dataIssueCreate)).toMatchObject({
    code: "rate_limited",
    retryable: true,
    retryAfterMs: 60000,
  });
  expect(calls).toHaveLength(1);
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
test.each([401, 403, 400, 429, 503])(
  "signed PUT %i preserves fileUpload uncertainty",
  async (status) => {
    const { call, fetch } = await setup(
      access,
      write({ assetUrl, uploadUrl: url, headers: [] }),
      new Response(null, { status }),
    );
    expect(await call("dataUpload", samples.dataUpload)).toEqual(unknownOutcome);
    expect(fetch.mock.calls[2]?.[1].method).toBe("PUT");
  },
);
test.each([
  "bad",
  "text/plain; charset=",
  'text/plain; charset="oops',
  'text/plain; charset=""',
  "text/plain; charset=utf-8; bad",
  "text/plain; charset=utf 8",
])("invalid MIME %s stops before preflight", async (contentType) => {
  const { call, fetch } = await setup();
  expect(await call("dataUpload", { ...samples.dataUpload, contentType })).toMatchObject({
    code: "invalid",
  });
  expect(fetch).not.toHaveBeenCalled();
});
test.each(["text/plain; charset=utf-8", 'text/plain; charset="utf-8"; name="a;\\"b"'])(
  "upload forwards valid MIME %s unchanged",
  async (contentType) => {
    const { call, calls } = await setup(access, { result: { success: false } });
    expect(await call("dataUpload", { ...samples.dataUpload, contentType })).toMatchObject({
      code: "rejected",
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.variables.contentType).toBe(contentType);
  },
);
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
test.each([
  ["missing confirmation", probeArgs.slice(0, 3)],
  ["mismatch", [...probeArgs.slice(0, 4), "other"]],
  ["production", ["data-probe", "--team", "bbP", "--confirm-disposable", "BBP"]],
] as const)("data-probe refuses %s before HTTP", async (_, args) => {
  const { harness, fetch } = await setup();
  const result = await harness.behavior.runCli([...args]);
  expect(result.exitCode).not.toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});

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
test("data-probe refuses an inaccessible team", async () => {
  const { fetch, exit } = await probe("missing");
  expect(exit).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(1);
});
test("data-probe reconciles a lost create by preallocated id in finally", async () => {
  const { report, archived, row } = await probe("lost");
  expect(report.error).toContain("unknown_outcome");
  expect(archived).toEqual([row.id]);
});
test("data-probe reports cleanup failure and honors the comment count", async () => {
  const { report, exit } = await probe("archive failure");
  expect(report.pagination.createdCount).toBe(1);
  expect(report.cleanup[0]).toMatchObject({ archived: false, error: "rejected" });
  expect(exit).toBe(1);
});

test.each([120, 135])(
  "headerless probe drains and archives after %i prior calls",
  async (prior) => {
    const { report, archived, row } = await probe("no costs", prior);
    expect(report.issues100Over5000).toBeNull();
    expect(report.pagination.error).toContain("complexity");
    expect(report.pagination.createdCount).toBeGreaterThan(0);
    expect(report.pagination).toMatchObject({
      pagesFetched: 1,
      missingNumbers: [],
      uniqueReturnedCount: report.pagination.createdCount,
    });
    expect(report.authorship.dataComments).toEqual(report.authorship.dataComment);
    expect(report.calls).toContainEqual(
      expect.objectContaining({ call: "dataComments", complexityPresent: false }),
    );
    expect(archived).toEqual([row.id]);
    expect(report.cleanup[0].archived).toBe(true);
    expect(report.reads.archived.dataIssue.ok).toBe(true);
  },
);
test("probe refuses before writing when the shared gate cannot cover cleanup", async () => {
  const { report, fetch, exit } = await probe(
    "no costs",
    DATA_LIMITS.foreground.points / MAX_QUERY_COST - 9,
  );
  expect(exit).toBe(1);
  expect(report.error).toContain("dataIssueCreate: shared");
  expect(
    fetch.mock.calls.some(([, init]) => JSON.parse(init.body).query.startsWith("mutation")),
  ).toBe(false);
});
test("a partial comment failure preserves the error and drains confirmed comments", async () => {
  const { report } = await probe("partial");
  expect(report.pagination).toMatchObject({
    createdCount: 2,
    error: "rejected",
    pagesFetched: 1,
    uniqueReturnedCount: 2,
    missingNumbers: [],
  });
  expect(report.error).toBe("dataCommentCreate: rejected");
  expect(report.cleanup[0].archived).toBe(true);
});
test("shared headroom reflects request count, updated charges and expiry without spending", () => {
  const gate = new RateGate({ load: () => null, save: () => {} });
  const { requests, points } = DATA_LIMITS.foreground;
  for (let i = 0; i < requests - 1; i++) {
    const observe = gate.admitData("org", i * 550, false);
    if (typeof observe !== "function") throw new Error("unexpected throttle");
    observe(new Headers({ "x-complexity": "1" }));
  }
  expect(gate.dataHeadroom("org", 3300000)).toBe(1);
  expect(gate.dataHeadroom("org", 3300000)).toBe(1);
  expect(gate.dataHeadroom("other", 3300000)).toBe(points / MAX_QUERY_COST);
  expect(gate.dataHeadroom("org", 7000000)).toBe(points / MAX_QUERY_COST);
});

test.each([{ requests: 18 }, { points: 90000 }])(
  "upstream quota %j refuses before create",
  async (limits) => {
    const { report, exit, fetch } = await probe("success", 0, limits);
    expect(exit).toBe(1);
    expect(report.error).toContain("dataIssueCreate: shared");
    expect(
      fetch.mock.calls.some(([, init]) => JSON.parse(init.body).query.startsWith("mutation")),
    ).toBe(false);
  },
);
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
test("4999 remaining upstream requests allow a complete probe", async () => {
  const { report, exit } = await probe("success", 0, { requests: 4999 });
  expect(exit).toBe(0);
  expect(report.pagination).toMatchObject({
    createdCount: 105,
    uniqueReturnedCount: 105,
    pagesFetched: 2,
    error: null,
  });
  expect(report.cleanup[0].archived).toBe(true);
});

test.each([false, true])(
  "foreground admission waits for refill (mutation %s)",
  async (mutation) => {
    const { call, calls, clock } = await setup(
      ...(mutation ? [access, write(issue)] : [{ ...access, result: issue }]),
    );
    const gate = new RateGate({ load: () => null, save: () => {} });
    gate.take(org.organizationId, T0, { tokens: BURST - Number(mutation) });
    const admit = gate.admitData.bind(gate);
    let refillAt = 0;
    using spy = vi.spyOn(RateGate.prototype, "admitData").mockImplementation((...args) => {
      if (refillAt) expect(performance.now()).toBeGreaterThanOrEqual(refillAt);
      const result = admit(...args);
      if (typeof result === "number") {
        // Allow for timer rounding at the millisecond boundary.
        refillAt = performance.now() + result - 1;
        clock.now += result;
      }
      return result;
    });
    const result = mutation
      ? await call("dataIssueCreate", samples.dataIssueCreate)
      : await call("dataIssue", get);
    expect(result).toMatchObject({ ok: true });
    expect(spy).toHaveBeenCalledTimes(mutation ? 3 : 2);
    expect(calls).toHaveLength(mutation ? 2 : 1);
  },
);
test("abort wakes a waiting RPC before another admission", async () => {
  const { harness, calls } = await setup();
  const controller = new AbortController();
  using spy = vi.spyOn(RateGate.prototype, "admitData").mockReturnValue(3000);
  const pending = harness.behavior.callRpc("dataIssue", get, {
    ...caller,
    signal: controller.signal,
  });
  await waitFor(
    () => spy.mock.calls.length,
    (n) => n === 1,
  );
  controller.abort();
  expect(await pending).toMatchObject({ code: "offline" });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(0);
}, 2000);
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

test("a refusal logs what spent the allowance, at most once a minute", async () => {
  const { call, clock, harness } = await setup(
    ...Array.from({ length: BURST - STREAM_RESERVE }, () => ({ ...access, result: page() })),
  );
  const background = { ...samples.dataIssues, background: true };
  const lines = () =>
    harness.inspection.logEntries.filter((e) => e.message.includes("Linear allowance"));
  for (let i = 0; i < BURST - STREAM_RESERVE; i++) await call("dataIssues", background);
  expect(lines()).toEqual([]);
  for (let i = 0; i < 3; i++)
    expect(await call("dataIssues", background)).toMatchObject({ code: "rate_limited" });
  expect(lines()).toHaveLength(1);
  expect(lines()[0]?.message).toContain("lastMinute: issues/background=290 lastHour:");
  clock.now += 400;
  expect(await call("dataIssues", background)).toMatchObject({ code: "rate_limited" });
  expect(lines()).toHaveLength(1);
});

test("a write and its own checks go ahead of reads once those have used up the hour", async () => {
  const { call, calls } = await setup(
    access,
    write(issue),
    access,
    write(issue),
    access,
    write(comment),
  );
  const gate = new RateGate({ load: () => null, save: () => {} });
  const { requests } = DATA_LIMITS.foreground;
  for (let n = requests; n > 0; n--) {
    const settle = gate.admitData(org.organizationId, T0 - n * 550, false);
    if (typeof settle === "function") settle(new Headers({ "x-complexity": "1" }));
  }
  const admit = gate.admitData.bind(gate);
  using _spy = vi.spyOn(RateGate.prototype, "admitData").mockImplementation(admit);
  expect(await call("dataIssue", get)).toMatchObject({ code: "rate_limited" });
  expect(await call("dataIssue", { ...get, reserve: "refresh", background: true })).toMatchObject({
    code: "rate_limited",
  });
  for (const name of ["dataIssueCreate", "dataIssueUpdate", "dataCommentCreate"] as const)
    expect(await call(name, samples[name])).toMatchObject({ ok: true });
  expect(calls).toHaveLength(6);
});

test("unwaited rate limits warn once per priority every 30 seconds", async () => {
  const { call, harness, calls } = await setup();
  using gate = vi.spyOn(RateGate.prototype, "admitData").mockReturnValue(60000);
  const now = Date.now();
  using time = vi.spyOn(Date, "now").mockReturnValue(now);
  const warnings = () =>
    harness.inspection.logEntries.filter(
      (e) => e.level === "warn" && e.message.startsWith("Linear rate limited"),
    );
  for (const background of [false, false, true])
    expect(await call("dataIssue", { ...get, background })).toMatchObject({ code: "rate_limited" });
  expect(warnings().map((e) => e.message)).toEqual(
    [false, true].map(
      (background) =>
        `Linear rate limited organizationId=org-1 endpoint=issue background=${background} local=true retryAfterMs=60000`,
    ),
  );
  time.mockReturnValue(now + 30000);
  await call("dataIssue", get);
  expect(warnings()).toHaveLength(3);
  expect(gate).toHaveBeenCalledTimes(4);
  expect(calls).toHaveLength(0);
});

test("issue mutations select delegate and distinguish set, clear and omission", async () => {
  const assigned = { ...issue, delegate: { id } };
  const { call, calls } = await setup(
    access,
    write(assigned),
    access,
    write(assigned),
    access,
    write({ ...issue, delegate: null }),
    access,
    write(issue),
  );
  expect(
    await call("dataIssueCreate", {
      ...team,
      id: issue.id,
      fields: { title: "test", delegateId: id },
    }),
  ).toMatchObject(ok({ delegate: { id } }));
  for (const delta of [{ delegateId: id }, { delegateId: null }, { title: "keep" }]) {
    const result = await call("dataIssueUpdate", { ...target, fields: delta });
    expect(result).toMatchObject(
      ok("delegateId" in delta ? { delegate: delta.delegateId ? { id } : null } : {}),
    );
    expect(calls.at(-1)?.variables.input).toStrictEqual(delta);
  }
  expect(calls[1]?.variables.input).toMatchObject({ delegateId: id });
  for (const op of calls.filter((c) => c.query.startsWith("mutation")))
    expect(op.query).toContain("delegate{id}");
});

test.each(["create", "update"] as const)(
  "self %s suppresses anonymous sessions but preserves human and unrelated starts",
  async (mode) => {
    const linear = agentLinear({ issue: { id: issue.id } });
    const original = linear.fetch;
    linear.fetch = async (url, init) => {
      const body = String(init?.body);
      if (body.includes("DataRead")) return Response.json({ data: access });
      if (body.includes("DataWrite"))
        return Response.json({ data: write({ ...issue, delegate: { id } }) });
      return original(url, init);
    };
    const clock = { now: Date.now() };
    const started = await startPlugin({ linear, clock });
    cleanups.push(started.stop);
    const { store, harness } = started.loaded;
    store.putInstallation({ ...store.installation(org.organizationId)!, appUserId: id }, clock.now);
    const send = async (
      sessionId: string,
      creatorId: string | null,
      actorId?: string,
      issueId = issue.id,
    ) => {
      const body = JSON.parse(createdEvent(clock.now, { sessionId }));
      body.appUserId = id;
      body.actor = actorId ? { id: actorId, type: "app" } : null;
      Object.assign(body.agentSession, { creatorId, issueId });
      body.agentSession.issue.id = issueId;
      expect((await started.deliver(JSON.stringify(body))).status).toBe(200);
      await waitFor(
        () => store.pendingEvents(10),
        (rows) => rows.length === 0,
      );
    };
    await send("creator", id);
    await send("actor", null, id);
    const result =
      mode === "create"
        ? await harness.behavior.callRpc(
            "dataIssueCreate",
            { ...team, id: issue.id, fields: { title: "test", delegateId: id } },
            caller,
          )
        : await harness.behavior.callRpc(
            "dataIssueUpdate",
            { ...target, fields: { delegateId: id } },
            caller,
          );
    expect(result).toMatchObject({ ok: true });
    clock.now += 59999;
    await send("anonymous", null);
    expect(store.delegationEvidence(org.organizationId, issue.id, 0)).toMatchObject({
      count: 3,
      sessions: 0,
      events: Array.from({ length: 3 }, () => ({ outcome: "ignored-self" })),
    });
    expect(started.world.spawns).toHaveLength(0);
    await send("human", "person", id);
    await waitFor(
      () => started.world.spawns.length,
      (n) => n === 1,
    );
    await send("external", null, undefined, crypto.randomUUID());
    expect(store.session("external")).not.toBeNull();
    clock.now++;
    await send("expired", null);
    expect(store.session("expired")).not.toBeNull();
  },
);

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

test("self creation without a caller UUID is guarded before the response and on readback", async () => {
  const { store, call, fetch } = await setup(access);
  store.putInstallation({ ...store.installation(org.organizationId)!, appUserId: id }, T0);
  let allocated = "";
  fetch
    .mockImplementationOnce(async () => Response.json({ data: access }))
    .mockImplementationOnce(async (_url, init) => {
      allocated = JSON.parse(String(init.body)).variables.input.id;
      expect(store.selfDelegated(org.organizationId, allocated, T0)).toBe(true);
      return Response.json({ data: write({ ...issue, id: allocated, delegate: { id } }) });
    });
  const result = await call("dataIssueCreate", {
    ...team,
    fields: { title: "test", delegateId: id },
  });
  expect(result).toMatchObject(ok({ id: allocated, delegate: { id } }));
  expect(store.selfDelegated(org.organizationId, allocated, T0)).toBe(true);
  expect(store.selfDelegated("other", allocated, T0)).toBe(false);
});

test("delegate evidence starts after the probe boundary and includes session-only events", async () => {
  const { store } = await setup();
  const append = (session: string, issueId?: string) => {
    const deliveryId = crypto.randomUUID();
    store.appendEvent({
      ...org,
      deliveryId,
      bodySha256: deliveryId,
      agentSessionId: session,
      type: "AgentSessionEvent",
      action: issueId ? "created" : "prompted",
      webhookTimestamp: T0,
      receivedAt: T0,
      hookdeckEventId: null,
      hookdeckAttempt: null,
      payload: JSON.stringify({ agentSession: { id: session, issueId } }),
    });
  };
  append("old", issue.id);
  append("new");
  const since = store.maxWebhookSeq();
  append("old");
  append("new", issue.id);
  append("new");
  expect(store.delegationEvidence(org.organizationId, issue.id, since)).toMatchObject({
    count: 2,
    events: [
      { sessionId: "new", action: "created" },
      { sessionId: "new", action: "prompted" },
    ],
  });
});
test("subscription validates local installation and read scope without GraphQL", async () => {
  const { store, calls, call } = await setup();
  for (let i = 0; i < 2; i++) expect(await call("dataSubscribe", org)).toMatchObject({ ok: true });
  expect(await call("dataSubscribe", { organizationId: "other" })).toMatchObject({
    code: "uninstalled",
  });
  store.putInstallation({ ...store.installation(org.organizationId)!, scope: "write" }, T0);
  expect(await call("dataSubscribe", org)).toMatchObject({ code: "missing_grant" });
  expect(calls).toHaveLength(0);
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
