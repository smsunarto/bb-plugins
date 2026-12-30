import { expect, onTestFinished, test } from "vite-plus/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGoogleCloudClient,
  GoogleCloudError,
  type GoogleCloudClient,
} from "../lib/google-cloud.ts";
import { createGoogleCloudSpend } from "./google-cloud-spend.ts";

const TABLE = "billing-proj.billing_export.gcp_billing_export_resource_v1_X";
const NOW = Date.parse("2026-12-18T23:00:00Z");

const FIELDS = [
  "kind",
  "name",
  "currency",
  "today_cost",
  "today_credits",
  "month_cost",
  "month_credits",
  "billed_through",
].map((name) => ({ name }));

function bigQueryReply(rows: Array<Array<string | null>>) {
  return {
    jobComplete: true,
    schema: { fields: FIELDS },
    rows: rows.map((row) => ({ f: row.map((v) => ({ v })) })),
  };
}

const EXPORT_ROWS = bigQueryReply([
  ["total", null, "USD", "2.7", "-2.7", "57.13", "-57.13", "2026-12-18T15:00:00Z"],
  ["model", "Gemini 4 Neon", null, "0", "0", "31.03", "-31.03", null],
  ["model", "Cloud Logging", null, "0", "0", "0", "0", null],
  ["model", "Gemini Nano Banana 3", null, "1.38", "-1.38", "4.96", "-4.96", null],
]);

const MONITORING = {
  timeSeries: [
    { metric: { labels: { type: "input" } }, points: [{ value: { int64Value: "69008811" } }] },
    { metric: { labels: { type: "output" } }, points: [{ value: { int64Value: "855878" } }] },
  ],
};

function fakeClient(replies: { bigQuery?: unknown; monitoring?: unknown | Error }) {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const client: GoogleCloudClient = {
    async json(url, init) {
      calls.push({ url, body: init?.body });
      if (url.includes("bigquery")) {
        if (replies.bigQuery instanceof Error) throw replies.bigQuery;
        return replies.bigQuery;
      }
      if (replies.monitoring instanceof Error) throw replies.monitoring;
      return replies.monitoring ?? {};
    },
  };
  return { client, calls };
}

function handler(
  client: GoogleCloudClient,
  options: { table?: string; project?: string | null; now?: () => number } = {},
) {
  return createGoogleCloudSpend({
    client,
    billingTable: async () => options.table ?? TABLE,
    quotaProject: async () => (options.project === undefined ? "proj-1" : options.project),
    now: options.now ?? (() => NOW),
  });
}

test("reads month, today, top models, and tokens the export has not priced", async () => {
  const { client, calls } = fakeClient({ bigQuery: EXPORT_ROWS, monitoring: MONITORING });
  const result = await handler(client)({});
  expect(result).toEqual({
    status: "ok",
    project: "proj-1",
    currency: "USD",
    today: { cost: 2.7, credits: -2.7 },
    month: { cost: 57.13, credits: -57.13 },
    models: [
      { name: "Gemini 4 Neon", today: 0, month: 31.03 },
      { name: "Gemini Nano Banana 3", today: 1.38, month: 4.96 },
    ],
    billedThrough: "2026-12-18T15:00:00Z",
    unbilledTokens: { input: 69008811, output: 855878 },
    checkedAt: "2026-12-18T23:00:00.000Z",
  });

  const [query, monitoring] = calls;
  expect(query?.url).toBe(
    "https://bigquery.googleapis.com/bigquery/v2/projects/billing-proj/queries",
  );
  const body = query?.body as {
    query: string;
    queryParameters: unknown;
    maximumBytesBilled: string;
  };
  expect(body.query).toContain(`FROM \`${TABLE}\``);
  expect(body.queryParameters).toEqual([
    { name: "project", parameterType: { type: "STRING" }, parameterValue: { value: "proj-1" } },
  ]);
  expect(body.maximumBytesBilled).toBe("2000000000");
  const params = new URL(monitoring?.url ?? "").searchParams;
  expect(
    monitoring?.url.startsWith("https://monitoring.googleapis.com/v3/projects/proj-1/timeSeries?"),
  ).toBe(true);
  expect(params.get("interval.startTime")).toBe("2026-12-18T15:00:00.000Z");
  expect(params.get("aggregation.alignmentPeriod")).toBe(`${8 * 3600}s`);
});

test("caches for five minutes unless asked to refresh", async () => {
  let now = NOW;
  const { client, calls } = fakeClient({ bigQuery: EXPORT_ROWS, monitoring: MONITORING });
  const read = handler(client, { now: () => now });
  await read({});
  now += 4 * 60_000;
  await read({});
  expect(calls.filter((call) => call.url.includes("bigquery"))).toHaveLength(1);
  await read({ refresh: true });
  now += 6 * 60_000;
  await read({});
  expect(calls.filter((call) => call.url.includes("bigquery"))).toHaveLength(3);
});

test("late successful queries cannot replace the newest successful refresh", async () => {
  const reply = (month: number) =>
    bigQueryReply([["total", null, "USD", "0", "0", String(month), "0", null]]);
  for (const failedRefresh of [false, true]) {
    let calls = 0;
    let resolve!: (value: unknown) => void;
    const late = new Promise<unknown>((done) => {
      resolve = done;
    });
    const read = handler({
      json: async () => {
        calls++;
        if (calls === 1) return late;
        if (failedRefresh) throw new Error("offline");
        return reply(2);
      },
    });
    const old = read({});
    await new Promise<void>((done) => setImmediate(done));
    await read({ refresh: true });
    resolve(reply(1));
    await old;
    expect(await read({})).toMatchObject({ status: "ok", month: { cost: failedRefresh ? 1 : 2 } });
    expect(calls).toBe(2);
  }
});

test("an empty month has no currency, no billed-through time, and skips Monitoring", async () => {
  const { client, calls } = fakeClient({
    bigQuery: bigQueryReply([["total", null, null, null, null, null, null, null]]),
  });
  const result = await handler(client)({});
  expect(result).toMatchObject({
    status: "ok",
    currency: null,
    month: { cost: 0, credits: 0 },
    models: [],
    billedThrough: null,
    unbilledTokens: null,
  });
  expect(calls).toHaveLength(1);
});

test("a Monitoring failure drops only the token line", async () => {
  const { client } = fakeClient({
    bigQuery: EXPORT_ROWS,
    monitoring: new GoogleCloudError("403 denied"),
  });
  expect(await handler(client)({})).toMatchObject({ status: "ok", unbilledTokens: null });
});

test("missing settings and bad table names never query", async () => {
  const { client, calls } = fakeClient({ bigQuery: EXPORT_ROWS });
  expect(await handler(client, { table: "  " })({})).toEqual({
    status: "unconfigured",
    missing: "table",
  });
  expect(await handler(client, { project: null })({})).toEqual({
    status: "unconfigured",
    missing: "project",
  });
  expect(await handler(client, { table: "a.b.c`; DROP" })({})).toMatchObject({ status: "error" });
  expect(calls).toHaveLength(0);
});

test("errors surface Google's message, or a generic one for anything else", async () => {
  const denied = fakeClient({ bigQuery: new GoogleCloudError("403 Access Denied: Table x") });
  expect(await handler(denied.client)({})).toEqual({
    status: "error",
    message: "403 Access Denied: Table x",
  });
  const pending = fakeClient({ bigQuery: { jobComplete: false } });
  expect(await handler(pending.client)({})).toMatchObject({ status: "error" });
  const offline = fakeClient({ bigQuery: new TypeError("fetch failed: secret-ish detail") });
  expect(await handler(offline.client)({})).toEqual({
    status: "error",
    message: "Couldn't reach Google Cloud",
  });
});

async function adcFile(contents: object): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ks-gcloud-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "application_default_credentials.json");
  await writeFile(path, JSON.stringify(contents));
  return path;
}

const USER_ADC = {
  type: "authorized_user",
  client_id: "cid",
  client_secret: "csecret",
  refresh_token: "rtoken",
  quota_project_id: "proj-1",
};

test("the client exchanges the ADC refresh token once and reuses the access token", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  let now = NOW;
  const client = createGoogleCloudClient({
    adcPath: await adcFile(USER_ADC),
    now: () => now,
    fetch: async (url, init) => {
      requests.push({ url, ...(init ? { init } : {}) });
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "atoken", expires_in: 3600 });
      }
      return Response.json({ ok: true });
    },
  });
  await client.json("https://example.googleapis.com/a");
  await client.json("https://example.googleapis.com/b", { method: "POST", body: { x: 1 } });
  expect(requests.map((request) => request.url)).toEqual([
    "https://oauth2.googleapis.com/token",
    "https://example.googleapis.com/a",
    "https://example.googleapis.com/b",
  ]);
  expect(new URLSearchParams(String(requests[0]?.init?.body)).get("refresh_token")).toBe("rtoken");
  expect(new Headers(requests[2]?.init?.headers).get("authorization")).toBe("Bearer atoken");
  expect(requests[2]?.init?.body).toBe('{"x":1}');

  now += 3600_000;
  await client.json("https://example.googleapis.com/c");
  expect(requests.filter((request) => request.url.includes("oauth2"))).toHaveLength(2);
});

test("client errors carry Google's message but never credentials", async () => {
  const failing = createGoogleCloudClient({
    adcPath: await adcFile(USER_ADC),
    fetch: async (url) =>
      url.includes("oauth2")
        ? Response.json({ access_token: "atoken", expires_in: 3600 })
        : Response.json({ error: { message: "Access Denied: atoken? no" } }, { status: 403 }),
  });
  const error = await failing.json("https://example.googleapis.com/a").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GoogleCloudError);
  expect((error as Error).message).toBe("403 Access Denied: atoken? no");

  const badGrant = createGoogleCloudClient({
    adcPath: await adcFile(USER_ADC),
    fetch: async () =>
      Response.json({ error: "invalid_grant", error_description: "Bad Request" }, { status: 400 }),
  });
  const grantError = (await badGrant.json("https://x").catch((e: unknown) => e)) as Error;
  expect(grantError.message).toContain("invalid_grant: Bad Request");
  expect(grantError.message).not.toContain("rtoken");
  expect(grantError.message).not.toContain("csecret");

  const serviceAccount = createGoogleCloudClient({
    adcPath: await adcFile({ type: "service_account" }),
    fetch: async () => Response.json({}),
  });
  await expect(serviceAccount.json("https://x")).rejects.toThrow("authorized_user");
});
