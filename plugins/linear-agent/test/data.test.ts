import { afterEach, expect, test, vi } from "vitest";
import { loadPlugin, seedInstall, T0, DAY_MS } from "./fixtures.ts";
import { BURST, STREAM_RESERVE, RateGate } from "../src/server/rate-gate.ts";
import type { DataInput, dataContract } from "../src/server/data-contract.ts";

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
  sortOrder: 1,
  dueDate: "2027-01-02",
};
const stamps = { createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const state = { id, name: "Backlog", color: "red", type: "backlog" };
const issue = {
  id: target.issueId,
  team: { id: team.teamId },
  ...stamps,
  ...fields,
  state,
  identifier: "A-1",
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
  botActor: null,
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
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});
async function setup(...answers: unknown[]) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fetch = vi.fn(async (url, init) => {
    if (String(url) === "https://api.linear.app/graphql") {
      const op = JSON.parse(String(init.body));
      calls.push(op);
    }
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer instanceof Response ? answer : Response.json({ data: answer });
  });
  const { store, harness } = await loadPlugin({ fetch });
  cleanups.push(() => harness.lifecycle.dispose());
  seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);
  return {
    calls,
    fetch,
    harness,
    call: <K extends keyof typeof dataContract>(name: K, input: DataInput<K>) =>
      harness.behavior.callRpc(name, input, caller),
  };
}
const get = { ...team, id: "A-1" };
const input = { ...target, id, url };
const samples = {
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
} satisfies { [K in keyof typeof dataContract]: DataInput<K> };
test.each(Object.keys(samples) as (keyof typeof samples)[])(
  "%s refuses missing grant",
  async (name) => {
    const { call, calls } = await setup({ organization: { id: "other" } });
    expect(await call(name, samples[name])).toMatchObject({ ok: false, code: "missing_grant" });
    expect(calls).toHaveLength(1);
  },
);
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
  expect(calls[1]?.variables.input).toEqual({ ...fields, id: issue.id, teamId: team.teamId });
  expect(calls[3]?.variables.input).toEqual(fields);
  expect(calls[5]?.variables.input).toEqual({
    issueId: issue.id,
    body,
    id,
    createAsUser: "crew",
    displayIconUrl: url,
  });
});
test("comments ordered across pages with id tie break", async () => {
  const a = { ...comment, id: "a" },
    b = { ...comment, id: "b" },
    c = { ...comment, createdAt: "2027-01-01T00:00:00Z" };
  const { call, calls } = await setup(
    access,
    { ...access, result: { nodes: [c, b], pageInfo: { hasNextPage: true, endCursor: "next" } } },
    { ...access, result: page(a) },
  );
  expect(await call("dataComments", target)).toEqual(ok([a, b, c]));
  expect(calls[2]?.variables.after).toBe("next");
});
test("issue attachments, workspace prefix, upsert and guarded deletion", async () => {
  const result = page(attachment);
  const { call } = await setup(
    { ...access, issue: { ...issue, result } },
    { ...access, result: page(attachment, { ...attachment, issue: { id, team: { id } } }) },
    access,
    write(attachment),
    { ...access, attachment },
    write(null),
    { ...access, attachment },
  );
  for (const p of [samples.dataAttachments, { ...team, first: 10, urlPrefix: url }])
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
  for (const code of ["unknown_outcome", "rejected", "missing_grant"])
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
    expect(await call("dataIssues", samples.dataIssues)).toEqual(ok(page()));
  expect(await call("dataIssues", samples.dataIssues)).toMatchObject({ code: "rate_limited" });
  expect(await call("dataIssue", get)).toMatchObject({ ok: true });
});

test("data caps count the whole installation while session capacity stays available", () => {
  const gate = new RateGate({ load: () => null, save: () => {} });
  const headers = new Headers({ "x-complexity": "1" });
  for (let i = 0; i < 1500; i++) {
    const record = gate.admitData("org", i * 1000, false);
    if (typeof record === "number") throw new Error("unexpected denial");
    record(headers);
  }
  expect(gate.admitData("org", 1500000, false)).toBe(2100000);
  expect(gate.take("org", 1500000)).toBe(0);
  expect(typeof gate.admitData("org", 3600000, false)).toBe("function");
  for (let i = 0; i < 120; i++)
    expect(typeof gate.admitData("other", i * 1000, false)).toBe("function");
  expect(gate.admitData("other", 120000, false)).toBe(3480000);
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
