import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adcTokenSource,
  createCloudSpendReader,
  parseExportTable,
  parseSpendResponse,
} from "../src/server/lib/cloud-spend.ts";

const TABLE = "example-billing.billing_export.gcp_billing_export_resource_v1_000000_000000_000000";

test("export tables must be project.dataset.table", () => {
  expect(parseExportTable(` ${TABLE} `)).toEqual({ project: "example-billing", path: TABLE });
  expect(parseExportTable("billing_export.table")).toBeNull();
  expect(parseExportTable("example-billing.dataset.table; DROP")).toBeNull();
  expect(parseExportTable("example-billing.data`set.table")).toBeNull();
});

test("a BigQuery row becomes gross spend with credits as positive amounts", () => {
  const spend = parseSpendResponse(
    {
      jobComplete: true,
      rows: [
        {
          f: [
            { v: "USD" },
            { v: "0.21" },
            { v: "-0.21" },
            { v: "57.43" },
            { v: "-57.43" },
            { v: "1796238000000000" },
          ],
        },
      ],
    },
    "example-ai",
    5,
  );
  expect(spend).toEqual({
    project: "example-ai",
    currency: "USD",
    today: { cost: 0.21, credits: 0.21 },
    week: { cost: 57.43, credits: 57.43 },
    billedThrough: 1_796_238_000_000,
    observedAt: 5,
  });
});

test("no billed usage reads zero with no currency, and an unfinished job is an error", () => {
  expect(parseSpendResponse({ jobComplete: true }, "example-ai", 1)).toMatchObject({
    currency: null,
    today: { cost: 0, credits: 0 },
    week: { cost: 0, credits: 0 },
    billedThrough: null,
  });
  expect(() => parseSpendResponse({ jobComplete: false }, "example-ai", 1)).toThrow(
    /did not finish/,
  );
});

test("the reader queries the export's project with parameters and a byte cap", async () => {
  const requests: { url: string; body: Record<string, unknown>; auth: string | null }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    requests.push({
      url,
      body: JSON.parse(String(init.body)),
      auth: new Headers(init.headers).get("authorization"),
    });
    return Response.json({ jobComplete: true, rows: [] });
  }) as unknown as typeof fetch;
  const read = createCloudSpendReader(
    async () => "token",
    fetchImpl,
    "America/Vancouver",
    () => 9,
  );
  const spend = await read({
    table: TABLE,
    project: "example-ai",
    signal: new AbortController().signal,
  });
  expect(spend.currency).toBeNull();
  const [request] = requests;
  expect(request?.url).toBe(
    "https://bigquery.googleapis.com/bigquery/v2/projects/example-billing/queries",
  );
  expect(request?.auth).toBe("Bearer token");
  expect(request?.body).toMatchObject({
    useLegacySql: false,
    maximumBytesBilled: "1000000000",
    formatOptions: { useInt64Timestamp: true },
    queryParameters: [
      { name: "project", parameterValue: { value: "example-ai" } },
      { name: "tz", parameterValue: { value: "America/Vancouver" } },
    ],
  });
  expect(String(request?.body.query)).toContain(`\`${TABLE}\``);
  expect(String(request?.body.query)).toContain("_PARTITIONTIME");
  expect(String(request?.body.query)).toContain("/ NULLIF(currency_conversion_rate, 0)");
});

test("BigQuery errors keep their message", async () => {
  const fetchImpl = (async () =>
    Response.json(
      { error: { message: "Access Denied: Table example" } },
      { status: 403 },
    )) as unknown as typeof fetch;
  const read = createCloudSpendReader(async () => "token", fetchImpl);
  await expect(
    read({ table: TABLE, project: "example-ai", signal: new AbortController().signal }),
  ).rejects.toThrow("BigQuery: Access Denied: Table example");
});

test("user ADC refreshes once and reuses the token until a minute before it expires", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-bar-adc-"));
  const path = join(dir, "adc.json");
  await writeFile(
    path,
    JSON.stringify({
      type: "authorized_user",
      client_id: "client",
      client_secret: "secret",
      refresh_token: "refresh",
    }),
  );
  let clock = 0;
  const forms: URLSearchParams[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    forms.push(new URLSearchParams(String(init.body)));
    return Response.json({ access_token: `token-${forms.length}`, expires_in: 3600 });
  }) as unknown as typeof fetch;
  try {
    const token = adcTokenSource({ GOOGLE_APPLICATION_CREDENTIALS: path }, fetchImpl, () => clock);
    const signal = new AbortController().signal;
    expect(await token(signal)).toBe("token-1");
    clock = 3_500_000;
    expect(await token(signal)).toBe("token-1");
    clock = 3_541_000;
    expect(await token(signal)).toBe("token-2");
    expect(forms[0]?.get("grant_type")).toBe("refresh_token");
    expect(forms[0]?.get("refresh_token")).toBe("refresh");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("spend reads are throttled, a failure keeps the last reading stale, and no project hides it", async () => {
  const { Effect } = await import("effect");
  const { cloudSpendPublisher } = await import("../src/server/lib/menu-bar.ts");
  let clock = 0;
  let fail = false;
  let reads = 0;
  const shown: unknown[] = [];
  const menu = {
    billing: { project: "example-ai" } as { project: string } | null,
    setCloudSpend: (next: unknown) => shown.push(next),
  };
  const warnings: string[] = [];
  const log = { warn: (message: string) => warnings.push(message) } as never;
  const publish = cloudSpendPublisher(
    {
      table: async () => TABLE,
      read: async ({ project }) => {
        reads += 1;
        if (fail) throw new Error("Access Denied");
        return {
          project,
          currency: "USD",
          today: { cost: 1, credits: 0 },
          week: { cost: 7, credits: 0 },
          billedThrough: null,
          observedAt: clock,
        };
      },
    },
    new AbortController().signal,
    menu,
    { drawable: true },
    log,
    () => clock,
  );
  await Effect.runPromise(publish(false));
  expect(reads).toBe(1);
  expect(shown.at(-1)).toMatchObject({ week: { cost: 7 }, error: null });
  // Polls wait 30 minutes; Refresh waits one.
  clock = 59_000;
  await Effect.runPromise(publish(true));
  expect(reads).toBe(1);
  fail = true;
  clock = 61_000;
  await Effect.runPromise(publish(true));
  expect(reads).toBe(2);
  expect(shown.at(-1)).toMatchObject({
    week: { cost: 7 },
    error: expect.stringMatching(/last reading/),
  });
  clock = 2 * 61_000;
  await Effect.runPromise(publish(true));
  // The same failure is logged once.
  expect(warnings).toHaveLength(1);
  menu.billing = null;
  await Effect.runPromise(publish(false));
  expect(shown.at(-1)).toBeNull();
});
